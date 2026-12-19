import { SeamError } from '../../../shared/seam-contracts/errors.ts'
import { adapterPermissionResponder } from './adapter-permissions.ts'
import { ADAPTER_CAPABILITIES, type AdapterCapability } from '../../../shared/seam-contracts/adapter-manifest.ts'
import { handoffFromPrompt, validateHandoff } from '../../../shared/seam-contracts/context-handoff.ts'
/**
 * subagent-remote 的 provider 本体:实现 dsh `SubagentProvider`(经 ctx.subagents
 * registerProvider 注册),把子代理**跨节点**运行 —— Scheduler 放置选节点 →
 * POST 承载节点 start → 回执结集 → 返回远端 `SubagentRun`(`localAgent: undefined`,
 * `out-of-process.ts` 的 `subprocessRunHandle` 先例)。
 *
 * 与 dsh 契约的对应(types.ts):
 * - `capabilities = NO_START_CAPABILITIES`:out-of-process 后端不支持
 *   outputSchema/depthLimit/toolFilter/persona,service 层先拒绝,绝不 accept-then-ignore。
 * - `inheritsParentContext = false`:child 只见传输快照,不继承父会话事件流。
 * - `result` never-reject on child failure(ok:true 内 stopReason 承载结局),
 *   reject on infrastructure fault(ok:false 回执/放置失败)。
 *
 * `start()` 时序(登记先行):childId mint 即登记回执表 —— 承载侧可能在任何时刻回执,
 * 注册必须早于放置请求(200 前到位),失败路径凭表删除回滚;dsh 契约以 start 返回
 * 为发布边界,拒绝时不留下任何可 dispose 的 run。
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  NO_START_CAPABILITIES,
  SUBAGENT_DESCRIPTOR_VERSION,
  captureDelegatedPolicyOverrides,
  delegationDepthOf,
} from '@deepseek-ai/dsh-subagent'
import type {
  ResolvedSubagentStartRequest,
  SubagentProvider,
  SubagentResult,
  SubagentRun,
} from '@deepseek-ai/dsh-subagent'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { Server } from 'node:http'

import { createCallbackServer } from './callback.ts'
import type { ChildResultSettler, PendingEntry } from './callback.ts'
import { resolveNacosNode } from './nacos.ts'
import {
  postChildStart,
  postChildStop,
  postPlacement,
  cancelPlacement,
  findPlacement,
} from './client.ts'
import type { ChildParentDescriptor, StartChildRequest } from '../../../shared/seam-contracts/subagent-host.ts'
import type { JobControlSeam } from '../../../shared/seam-contracts/job-virtualization.ts'
import type { SessionMeterScope } from '../../../shared/seam-contracts/meter-attribution.ts'
import { ReceiptConflictError } from '../../../shared/subagent-receipts.ts'
import type { CallbackInbox } from '../../../shared/subagent-receipts.ts'
import type { PlacementRecovery } from './placement-recovery.ts'
import type { PlacementResult } from './client.ts'
import { HungSubagentError, RemoteSubagentError } from './error.ts'
import { recoveryChain, type PlacedRun, type Transfer } from './recovery-chain.ts'
import { describeProjectWorkspace } from './project-workspace.ts'
import { confirmRemoteReceipt, schedulerOutcome } from './result-recovery.ts'
import { parseProjectWorkspaceBindings, projectWorkspaceCapability, type ProjectWorkspaceBinding } from '../../../shared/seam-contracts/subagent-host.ts'

export interface RemoteConfig {
  /** Trusted process service, never accepted from model input or patch configuration. */
  readonly meteringScope?: SessionMeterScope
  /** Resolve the current process service at each start; service replacement is a fence. */
  readonly getMeteringScope?: () => SessionMeterScope | undefined
  readonly connectionString?: string
  /** Scheduler base(经 X-Lumo-Realm 头信任注入;生产经边缘网关,§6.3 转 mTLS)。 */
	readonly schedulerUrl: string
	readonly controlPlaneToken?: string
  /** 放置应答 node_id → 承载节点 base URL(静态表;节点自我登记后续切片)。 */
  readonly nodeUrls: Readonly<Record<string, string>>
  /** host 端点共享令牌(承载侧 `tokens` 同值)。 */
  readonly hostTokens: Readonly<Record<string, string>>
  /** Optional Naming source used when nodeUrls has no entry for a scaled node. */
  readonly nacosUrl?: string
  readonly nacosService?: string
  readonly nacosGroup?: string
  /** Shared token fallback; individual hostTokens entries still take precedence. */
  readonly defaultHostToken?: string
  /** Restrict placement to the parent node's execution cluster when set. */
  readonly clusterId?: string
  readonly realm: string
  readonly ownerUserId?: string
  /** 回调接收端口(provider 进程内 createServer)。 */
  readonly callbackPort: number
  readonly callbackHost?: string
  /** Bind address for the callback listener; callbackHost remains the advertised DNS name. */
  readonly callbackBindHost?: string
  /** Injected control channel; absent only in focused provider tests/legacy wiring. */
  readonly jobControl?: JobControlSeam
  readonly controlActor?: string
  readonly controlRole?: string
  readonly placementTimeoutMs?: number
  readonly placementPollIntervalMs?: number
  readonly reconciliationIntervalMs?: number
  readonly projectBindings?: ProjectWorkspaceBinding[]
  readonly placementRecovery?: PlacementRecovery
  readonly isolation?: 'worktree'
  readonly hungRetryLimit?: number
  readonly adapterId?: string
  readonly adapterContinuable?: boolean
  readonly requiredAdapterCapabilities?: AdapterCapability[]
}

export class RemoteSubagentProvider implements SubagentProvider {
  readonly name: string
  readonly capabilities = NO_START_CAPABILITIES
  readonly inheritsParentContext = false

  private readonly pending: Map<string, PendingEntry>
  private readonly projectBindings: ProjectWorkspaceBinding[]
  private reconciliationTimer?: ReturnType<typeof setInterval>
  private reconciliation?: Promise<void>
  private closed = false
  private readonly shutdown = new AbortController()
  private readonly admissions = new Set<Promise<SubagentRun>>()
  /** Same continuation request must share one durable child identity in this process. */
  private readonly continuations = new Map<string, Promise<SubagentRun>>()
  private closing?: Promise<void>
	private readonly scheduler: string
	private readonly controlPlaneToken: string | undefined
  private readonly nodeUrls: Readonly<Record<string, string>>
  private readonly hostTokens: Readonly<Record<string, string>>
	private readonly nacosUrl: string | undefined
	private readonly nacosService: string
	private readonly nacosGroup: string
	private readonly defaultHostToken: string | undefined
	private readonly clusterId: string
  private readonly realm: string
  private readonly callbackHost: string
  /** 装配配置引用:callbackPort 在 assembleRemote 之后、start() 之前可能被回填
   * (listen(0) 内核分配 → 回填,消除 freePort TOCTOU)—— 所以每次 start 现读,不复制。 */
  private readonly config: RemoteConfig

  constructor(config: RemoteConfig, pending: Map<string, PendingEntry>, name = 'lumo-remote', private readonly receipts?: CallbackInbox) {
    if (config.reconciliationIntervalMs !== undefined && (!Number.isSafeInteger(config.reconciliationIntervalMs) || config.reconciliationIntervalMs < 10)) throw new Error('reconciliationIntervalMs must be at least 10')
    if (config.adapterId !== undefined && !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(config.adapterId)) throw new Error('Invalid remote adapter ID')
    if (config.requiredAdapterCapabilities && (!config.adapterId || config.requiredAdapterCapabilities.some(value => !(ADAPTER_CAPABILITIES as readonly string[]).includes(value)))) throw new Error('Invalid remote adapter capabilities')
    if (config.hungRetryLimit !== undefined && (!Number.isSafeInteger(config.hungRetryLimit) || config.hungRetryLimit < 0 || config.hungRetryLimit > 3)) throw new Error('hungRetryLimit must be an integer from 0 to 3')
    if (config.adapterContinuable && (!config.adapterId || !receipts?.reserveContinuation || !receipts.rotateContinuation || !config.placementRecovery || !config.ownerUserId || config.isolation)) throw new Error('Continuable adapters require durable continuation receipts, placement recovery and a stable bound workspace')
    this.projectBindings = parseProjectWorkspaceBindings(config.projectBindings ?? [])
    this.name = name
    this.pending = pending
    this.config = config
		this.scheduler = config.schedulerUrl.replace(/\/+$/, '')
		this.controlPlaneToken = config.controlPlaneToken
    this.nodeUrls = config.nodeUrls
		this.hostTokens = config.hostTokens
		this.nacosUrl = config.nacosUrl?.replace(/\/+$/, '')
		this.nacosService = config.nacosService ?? 'lumo-dsh-node'
		this.nacosGroup = config.nacosGroup ?? 'DEFAULT_GROUP'
		this.defaultHostToken = config.defaultHostToken
		this.clusterId = config.clusterId ?? ''
    this.realm = config.realm
    this.callbackHost = config.callbackHost ?? '127.0.0.1'
  }

  private admit<T extends SubagentRun>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new RemoteSubagentError('Remote provider is closed', 'REMOTE_PROVIDER_CLOSED'))
    const admission = operation()
    this.admissions.add(admission)
    void admission.finally(() => this.admissions.delete(admission)).catch(() => {})
    return admission
  }

  start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    return this.admit(async () => {
      const cancel = new AbortController()
      const input = { ...request, signal: AbortSignal.any([request.signal, this.shutdown.signal, cancel.signal]) }
      const first = await this.startRun(input)
      // Recovery admissions must also drain on shutdown before the pool closes.
      const chain = recoveryChain(first, input, cancel, this.config.hungRetryLimit ?? 1,
        (transfer, seed, avoidNodes) => this.admit(() => this.startRun(input, seed, avoidNodes, undefined, transfer.childId, transfer)))
      return remoteRunHandle(String(first.id), chain.result, chain.stop)
    })
  }

  /** Explicit platform continuation; upstream one-shot providers remain truthful. */
  continueAdapter(childId: string, request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    const continuationKey = continuationRequestKey(childId, request, this.realm, this.config.adapterId, this.config.ownerUserId,
      this.projectBindings, this.config.requiredAdapterCapabilities ?? [])
    const active = this.continuations.get(continuationKey)
    if (active) return active
    const operation = this.admit(async () => {
      const prior = await this.receipts?.get(this.realm, childId)
      if (!this.config.adapterContinuable || !prior?.body?.adapterSession?.resumable || !prior.body.ok || prior.body.stopReason !== 'completed'
        || !prior.nodeId || prior.ownerUserId !== this.config.ownerUserId || prior.parentSessionId !== String(request.parent.session.header.id)) throw new RemoteSubagentError('No completed adapter session belongs to this parent', 'ADAPTER_NOT_CONTINUABLE')
      const requestKey = continuationKey
      let continuationId = await this.receipts!.reserveContinuation!(this.realm, requestKey,
        continuationChildId(childId, request, this.realm, this.config.adapterId, this.config.ownerUserId, this.projectBindings,
          this.config.requiredAdapterCapabilities ?? []))
      // A retry after a parent restart reattaches to the durable operation ID.
      // If cleanup conclusively ABORTED an unregistered placement, rotate that
      // ID with a database CAS; Scheduler task IDs are intentionally sticky
      // after cancellation and cannot be reused for a fresh attempt.
      const existing = await this.receipts!.get(this.realm, continuationId)
      if (existing) return this.recoverRun(continuationId, request.parent)
      const priorPlacement = await findPlacement({ base: this.scheduler, realm: this.realm, childId: continuationId,
        controlPlaneToken: this.controlPlaneToken, signal: AbortSignal.any([request.signal, this.shutdown.signal]) })
      if (String(priorPlacement?.state).toUpperCase() === 'ABORTED') {
        continuationId = await this.receipts!.rotateContinuation!(this.realm, requestKey, continuationId, randomUUID())
        const rotatedReceipt = await this.receipts!.get(this.realm, continuationId)
        if (rotatedReceipt) return this.recoverRun(continuationId, request.parent)
      }
      try {
        return await this.startRun({ ...request, signal: AbortSignal.any([request.signal, this.shutdown.signal]) }, undefined, undefined,
          { sessionId: prior.body.adapterSession.id, nodeId: prior.nodeId }, continuationId)
      } catch (error) {
        if (error instanceof ContinuationAlreadyClaimedError) return this.waitForContinuation(continuationId, request)
        if (error instanceof ReceiptConflictError) {
          // A different provider may have registered this deterministic ID
          // after our read. Its immutable receipt owns the placement; attach
          // to it instead of cancelling the task ID shared by both providers.
          const existing = await this.receipts!.get(this.realm, continuationId)
          if (existing?.attempt && existing.nodeId && existing.ownerUserId === this.config.ownerUserId
            && existing.parentSessionId === String(request.parent.session.header.id)) return this.recoverRun(continuationId, request.parent)
        }
        throw error
      }
    })
    this.continuations.set(continuationKey, operation)
    void operation.then(run => {
      // Keep the identity reservation for the whole remote result lifetime;
      // removing it when startRun() returns leaves a window where a retry can
      // overwrite the same pending child before its first receipt arrives.
      void run.result.finally(() => {
        if (this.continuations.get(continuationKey) === operation) this.continuations.delete(continuationKey)
      }).catch(() => {})
    }, () => {
      if (this.continuations.get(continuationKey) === operation) this.continuations.delete(continuationKey)
    }).catch(() => {})
    return operation
  }

  private async waitForContinuation(childId: string, request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    const timeoutMs = this.config.placementTimeoutMs ?? 120_000
    const deadline = Date.now() + timeoutMs
    const signal = AbortSignal.any([request.signal, this.shutdown.signal, AbortSignal.timeout(timeoutMs)])
    for (;;) {
      signal.throwIfAborted()
      const existing = await this.receipts!.get(this.realm, childId)
      if (existing?.attempt && existing.nodeId) return this.recoverRun(childId, request.parent)
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new RemoteSubagentError('Another provider is still establishing this adapter continuation; retry with the same request', 'REMOTE_CONTINUATION_IN_PROGRESS')
      await delay(Math.min(100, remaining), undefined, { signal })
    }
  }

  private async startRun(request: ResolvedSubagentStartRequest, recoverySeed?: unknown[], avoidNodes?: string[], continuation?: { sessionId: string; nodeId: string }, childIdOverride?: string, transfer?: Transfer): Promise<PlacedRun> {
    const childId = SessionId(childIdOverride ?? randomUUID())
    // per-run 鉴权能力段(评审 Important):secret 随 callbackUrl 下达,承载节点
    // 原样 POST 回执即落地 —— 回调接口网络开放、无调用方认证,能力段即最小鉴权;
    // secret 每次 start 重新 mint(重放另一次 run 的 secret 无效)。
    const secret = randomUUID()

    // 父描述在第一个 await 前同步采集:父切换/策略变更属于父的未来,不属于这个 child
    // (child-agent.ts 同训;captureDelegatedPolicyOverrides 需活 parent,本处即父进程)。
    const parent = describeParent(request.parent)
    const handoff = handoffFromPrompt(request.prompt)
    const meterScope = this.config.getMeteringScope ? this.config.getMeteringScope() : this.config.meteringScope
    if (this.config.getMeteringScope && !meterScope?.capture) throw new Error('metering: current Session authority service is unavailable')
    const meterAuthority = meterScope?.capture?.(String(parent.sessionId))
    const assertMeterAuthority = async () => {
      if (this.config.getMeteringScope && this.config.getMeteringScope() !== meterScope) throw new Error('metering: Session authority service was replaced')
      await meterAuthority?.assertCurrent()
      if (this.config.getMeteringScope && this.config.getMeteringScope() !== meterScope) throw new Error('metering: Session authority service was replaced')
    }
    if (handoff) {
      const owner = meterAuthority?.attribution?.context.userId
      if (!owner) throw new Error('Handoff requires current inherited owner authority')
      validateHandoff(handoff, { ...handoff.permissions, realm: this.realm, ownerUserId: owner, tools: [] }, Date.now())
    }
    const cwd = request.parent.session.header.cwd === undefined && !this.projectBindings.length ? undefined : request.cwd
    const project = await describeProjectWorkspace(this.realm, cwd, this.projectBindings)
    request.signal.throwIfAborted()
    if (this.config.adapterId && !project) throw new Error('Adapter execution requires a configured project workspace')
    if (this.config.isolation && !project) throw new Error('Worktree isolation requires a configured project workspace')
    const body: StartChildRequest = {
      childId,
      realm: this.realm,
      ...(handoff ? { handoff } : {}),
      ...(recoverySeed ? { recoverySeed } : {}),
      ...(request.label !== undefined ? { label: request.label } : {}),
      prompt: request.prompt,
      descriptor: {
        version: SUBAGENT_DESCRIPTOR_VERSION,
        mode: this.config.adapterContinuable ? 'continuable' : 'one-shot',
        provider: this.name,
        ...(request.label === undefined ? {} : { label: request.label }),
      },
      parent,
      ...(project ? { project } : {}),
      ...(this.config.adapterId ? { adapterId: this.config.adapterId, requiredAdapterCapabilities: this.config.requiredAdapterCapabilities ?? [] } : {}),
      ...(continuation ? { adapterSessionId: continuation.sessionId } : {}),
      ...(this.config.isolation ? { isolation: this.config.isolation } : {}),
      callbackUrl: `http://${this.callbackHost}:${this.config.callbackPort}/subagent/result/${childId}/${secret}`,
    }

    // 登记先行 + 失败滚回:host 的 200 与回执是两个独立请求,没有顺序保证;
    // 回执表不提前登记的话,host 的回执可能先于 start 返回(200 已寄出、child 已跑完)
    // 撞上「未注册 → 404」,父侧将永远等不到结集。
	let resolveResult!: (value: SubagentResult) => void
	let rejectResult!: (reason?: unknown) => void
	const result = new Promise<SubagentResult>((resolve, reject) => {
		resolveResult = resolve
		rejectResult = reject
	})
	// Observe failures that arrive before start() publishes the run handle.
	// The consumer still receives the original, rejected result Promise.
	void result.catch(() => {})
	const pendingEntry: PendingEntry = { secret, settler: settleOf(childId, resolveResult, rejectResult) }
	this.pending.set(childId, pendingEntry)

    if (this.config.adapterId) pendingEntry.permission = adapterPermissionResponder(request.parent, request.signal, assertMeterAuthority)

    // placement 是否已落 scheduler 账:201 之后失败必须回报终态(F1a),
    // 否则 PLACED 槽位无任务级 GC、永久泄漏;202/放置失败则从未占用,无需上报。
    let placement: PlacementResult | undefined
    let placementOwnerToken: string | undefined
    let placementRecoveryFinished = false
    // If the durable claim could not be confirmed, cancellation is unsafe:
    // this deterministic task ID may belong to another provider process.
    let ownsPlacementRecovery = this.config.placementRecovery === undefined
    try {
			if (this.config.placementRecovery) {
        placementOwnerToken = await this.config.placementRecovery.begin(childId, (this.config.placementTimeoutMs ?? 120_000) + 60_000)
        if (!placementOwnerToken) throw new ContinuationAlreadyClaimedError()
        ownsPlacementRecovery = true
      }
      if (continuation) {
        const existing = await this.receipts?.get(this.realm, childId)
        if (existing) {
          ownsPlacementRecovery = false
          if (placementOwnerToken) await this.config.placementRecovery?.finish(childId, placementOwnerToken)
          throw new ContinuationAlreadyClaimedError()
        }
      }
			placement = await postPlacement({ base: this.scheduler, realm: this.realm, childId, clusterId: this.clusterId,
        controlPlaneToken: this.controlPlaneToken, signal: request.signal, requires: [...(project ? [{ key: projectWorkspaceCapability(project) }] : []), ...(this.config.isolation ? [{ key: 'isolation:worktree' }] : []), ...(this.config.adapterId ? [{ key: 'adapter.' + this.config.adapterId }, ...(this.config.requiredAdapterCapabilities ?? []).map(capability => ({ key: 'adapter.' + this.config.adapterId + '.' + capability }))] : [])],
        avoidNodes, requiredNodeId: continuation?.nodeId, placementTimeoutMs: this.config.placementTimeoutMs, pollIntervalMs: this.config.placementPollIntervalMs })
		if (placementOwnerToken && !await this.config.placementRecovery?.recordPlacement(childId, placementOwnerToken, placement)) {
        throw new RemoteSubagentError('Placement setup ownership was fenced before host start', 'REMOTE_PLACEMENT_FENCED')
      }
		pendingEntry.attempt = placement.attempt
      if (continuation && placement.nodeId !== continuation.nodeId) throw new Error('Scheduler changed the durable adapter host')
      if (avoidNodes?.includes(placement.nodeId)) throw new RemoteSubagentError('Scheduler returned a previously stopped node', 'REMOTE_RECOVERY_NODE_REUSED')
      transfer?.assigned(placement.nodeId)
      request.signal.throwIfAborted()
      pendingEntry.nodeId = placement.nodeId
		const nodeId = placement.nodeId
	  const nodeUrl = await this.resolveNodeUrl(nodeId)
      if (nodeUrl === undefined) {
	        throw new RemoteSubagentError(`未找到节点 ${nodeId} 的登记地址`, 'NODE_URL_UNKNOWN')
      }
      const token = this.hostTokens[nodeId] ?? this.defaultHostToken
      if (token === undefined || token === '') {
        throw new RemoteSubagentError(`节点 ${nodeId} 未配置承载令牌`, 'HOST_TOKEN_UNKNOWN')
      }
      await this.receipts?.register(this.realm, childId, {
        secretHash: createHash('sha256').update(secret).digest('hex'), attempt: placement.attempt, nodeId: placement.nodeId,
        parentSessionId: String(parent.sessionId), ...(this.config.ownerUserId ? { ownerUserId: this.config.ownerUserId } : {}),
      })
      await assertMeterAuthority()
      const meteringDelegation = await meterScope?.delegate?.(this.realm, String(parent.sessionId), String(childId))
      if (meterAuthority?.attribution && !meteringDelegation) throw new Error('metering: remote child requires inherited Session authority')
      await assertMeterAuthority()
      if (handoff) validateHandoff(handoff, { ...handoff.permissions, realm: this.realm, ownerUserId: meterAuthority!.attribution!.context.userId, tools: [] }, Date.now())
      await postChildStart({ base: nodeUrl.replace(/\/+$/, ''), realm: this.realm, token, signal: request.signal,
        request: { ...body, ...(meteringDelegation ? { meteringDelegation } : {}), schedulerAttempt: placement.attempt, schedulerNodeId: placement.nodeId } })
      // Disposal may overlap a successful response or its durable bookkeeping.
      // Let the catch path persist cancellation before the runtime closes its DB.
      request.signal.throwIfAborted()
      if (placementOwnerToken && !await this.config.placementRecovery?.finish(childId, placementOwnerToken)) {
        throw new RemoteSubagentError('Placement setup ownership was fenced before handoff completed', 'REMOTE_PLACEMENT_FENCED')
      }
      placementRecoveryFinished = placementOwnerToken !== undefined
      // finish() awaits PostgreSQL. Shutdown or caller cancellation can arrive
      // while that DELETE is in flight, after which the original durable row is
      // gone. Recheck at the handoff boundary so the catch path can recreate a
      // cancellation claim before the provider closes its database pool.
      request.signal.throwIfAborted()
      const { attempt } = placement
      const directStop = async () => {
        try {
          await postChildStop({ base: nodeUrl.replace(/\/+$/, ''), realm: this.realm, token, childId, attempt, nodeId })
        } catch (error) {
          // A timeout has an unknown outcome. Repeat through the durable
          // Scheduler authority for this exact assignment only. A denial is final.
          if (!(error instanceof SeamError) || !['timeout', 'unavailable'].includes(error.code)) throw error
          await cancelPlacement({ base: this.scheduler, realm: this.realm, childId, attempt, nodeId, controlPlaneToken: this.controlPlaneToken })
        }
      }
      const correlationId = randomUUID()
      const stop = this.config.jobControl === undefined
        ? directStop
        : async () => {
          const decision = await this.config.jobControl!.dispatch({
            ref: { sessionRef: String(parent.sessionId), node: nodeId, jobId: String(childId) },
            command: 'kill', actor: this.config.controlActor ?? 'subagent-parent',
            role: this.config.controlRole ?? 'operator', reason: 'parent disposed',
            correlationId,
          })
          if (!decision.allowed) {
            throw new RemoteSubagentError(`远端子代理取消被控制通道拒绝: ${decision.reason}`, 'CONTROL_DENIED')
          }
        }
      pendingEntry.reconcilable = true
      this.watch(result)
      return Object.assign(remoteRunHandle(childId, result, async () => { await stop(); await this.reconcile() }), { nodeId })
    } catch (e) {
      // 未被承载侧接受的 child 不存在可结集回执:摘表,不给 mock host 留幽灵
      this.pending.delete(childId)
      // A timeout may mean the child actually started. Persist cancellation
      // before attempting it; never declare a live execution FAILED just to free capacity.
      if (ownsPlacementRecovery && !(e instanceof ReceiptConflictError) && !(e instanceof ContinuationAlreadyClaimedError)) {
        try {
          if (this.config.placementRecovery && placementOwnerToken && placementRecoveryFinished) {
            const cleanupOwner = await this.config.placementRecovery.begin(childId, (this.config.placementTimeoutMs ?? 120_000) + 60_000)
            if (cleanupOwner) await this.config.placementRecovery.cancel(childId, placement, cleanupOwner)
            else await cancelPlacement({ base: this.scheduler, realm: this.realm, childId, controlPlaneToken: this.controlPlaneToken, ...placement })
          } else if (this.config.placementRecovery && placementOwnerToken) await this.config.placementRecovery.cancel(childId, placement, placementOwnerToken)
          else await cancelPlacement({ base: this.scheduler, realm: this.realm, childId, controlPlaneToken: this.controlPlaneToken, ...placement })
        } catch {
          // Recovery uses a fresh child ID. Keep a retry fenced to that ID and
          // assignment even when the initial cancellation response was lost.
          transfer?.cleanupFailed(async () => {
            await cancelPlacement({ base: this.scheduler, realm: this.realm, childId, controlPlaneToken: this.controlPlaneToken, ...placement })
          })
        }
      } else if (ownsPlacementRecovery && e instanceof ReceiptConflictError) {
        // Registration conflict proves another durable owner may be running
        // this task ID. Release our setup marker without touching Scheduler.
        try { if (placementOwnerToken) await this.config.placementRecovery?.finish(childId, placementOwnerToken) } catch { /* Keep the conflict as the causal error. */ }
      }
      throw e
    }
  }

  /** Explicitly reattach transport state; this never starts or replays a child. */
  recover(childId: string, parent: Agent): Promise<SubagentRun> {
    return this.admit(() => this.recoverRun(childId, parent))
  }

  private async recoverRun(childId: string, parent: Agent): Promise<SubagentRun> {
    const receipt = await this.receipts?.get(this.realm, childId)
    if (this.closed) throw new RemoteSubagentError('Remote provider is closed', 'REMOTE_PROVIDER_CLOSED')
    if (!receipt?.attempt || !receipt.nodeId || !this.config.ownerUserId || receipt.ownerUserId !== this.config.ownerUserId
      || !receipt.parentSessionId || receipt.parentSessionId !== String(parent.session.header.id)) {
      throw new RemoteSubagentError('No recoverable child belongs to this parent identity', 'REMOTE_RUN_NOT_RECOVERABLE')
    }
    if (this.pending.has(childId)) throw new RemoteSubagentError('This child already has an attached result consumer', 'REMOTE_RUN_ALREADY_ATTACHED')
    let resolve!: (result: SubagentResult) => void
    let reject!: (error: unknown) => void
    const result = new Promise<SubagentResult>((yes, no) => { resolve = yes; reject = no })
    void result.catch(() => {})
    const entry: PendingEntry = { secretHash: receipt.secretHash, attempt: receipt.attempt,
      nodeId: receipt.nodeId, settler: settleOf(childId, resolve, reject) }
    this.pending.set(childId, entry)
    entry.reconcilable = true
    this.watch(result)
    await this.reconcile()
    return remoteRunHandle(childId, result, async () => {
      await cancelPlacement({ base: this.scheduler, realm: this.realm, childId, attempt: receipt.attempt,
        nodeId: receipt.nodeId, controlPlaneToken: this.controlPlaneToken })
      await this.reconcile()
    })
  }

  private watch(result: Promise<SubagentResult>): void {
    if (!this.reconciliationTimer && !this.closed) {
      this.reconciliationTimer = setInterval(() => { void this.reconcile() }, this.config.reconciliationIntervalMs ?? 5_000)
      this.reconciliationTimer.unref()
    }
    void result.finally(() => {
      // The callback may settle immediately before deleting its pending entry.
      queueMicrotask(() => { if (!this.pending.size) { clearInterval(this.reconciliationTimer); this.reconciliationTimer = undefined } })
    }).catch(() => {})
  }

  /** Reconcile only published runs. Failed network/database reads leave them
   * waiting; the next pass retries using durable assignment identity. */
  reconcile(): Promise<void> {
    if (this.closed) return Promise.resolve()
    if (this.reconciliation) return this.reconciliation
    this.reconciliation = (async () => {
      const entries = [...this.pending].filter(([, entry]) => entry.reconcilable && entry.attempt && entry.nodeId)
      for (let offset = 0; offset < entries.length; offset += 8) {
        await Promise.all(entries.slice(offset, offset + 8).map(async ([childId, entry]) => {
          try {
            const identity = { base: this.scheduler, realm: this.realm, childId, attempt: entry.attempt!, nodeId: entry.nodeId!, controlPlaneToken: this.controlPlaneToken }
            let receipt = await this.receipts?.get(this.realm, childId)
            if (receipt && (receipt.attempt !== entry.attempt || receipt.nodeId !== entry.nodeId)) return
            let outcome = receipt?.body ? await confirmRemoteReceipt(identity, receipt.body) : await schedulerOutcome(identity)
            // A callback may have committed while Scheduler was queried. Its
            // actual result takes precedence over a missing-receipt diagnosis.
            if (outcome && !receipt?.body && this.receipts) {
              receipt = await this.receipts.get(this.realm, childId)
              if (receipt?.body && receipt.attempt === entry.attempt && receipt.nodeId === entry.nodeId) outcome = await confirmRemoteReceipt(identity, receipt.body)
            }
            if (outcome && this.pending.get(childId) === entry) {
              this.pending.delete(childId)
              entry.settler(outcome)
            }
          } catch { /* Connectivity/unknown state is not proof of failure. */ }
        }))
      }
    })().finally(() => { this.reconciliation = undefined })
    return this.reconciliation
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    this.shutdown.abort(new RemoteSubagentError('Remote provider is closed', 'REMOTE_PROVIDER_CLOSED'))
    clearInterval(this.reconciliationTimer)
    return this.closing = (async () => {
      await Promise.allSettled(this.admissions)
      await this.reconciliation
      for (const [childId, entry] of this.pending) entry.settler({ runId: childId, ok: false,
        code: 'REMOTE_PARENT_STOPPED', message: 'The parent runtime stopped; recover the durable run after restart.' })
      this.pending.clear()
    })()
  }

	private async resolveNodeUrl(nodeId: string): Promise<string | undefined> {
	  const configured = this.nodeUrls[nodeId]
	  if (configured !== undefined && configured !== '') return configured
	  if (this.nacosUrl === undefined) return undefined
	  try {
	    const endpoint = await resolveNacosNode({
	      baseUrl: this.nacosUrl,
	      serviceName: this.nacosService,
	      groupName: this.nacosGroup,
	    }, nodeId)
	    return endpoint?.baseUrl
	  } catch (error: unknown) {
	    throw new RemoteSubagentError(
	      `Nacos 节点查询失败(${nodeId}): ${error instanceof Error ? error.message : String(error)}`,
	      'NODE_DISCOVERY_FAILED',
	    )
	  }
	}
}

/** Internal signal that a duplicate continuation must wait for/attach to its owner. */
class ContinuationAlreadyClaimedError extends Error {}

/** 父侧本地真实采集(dsh 公开件):session header + agent options + 委派策略快照。 */
function describeParent(parent: Agent): ChildParentDescriptor {
  const header = parent.session.header
  const overrides = captureDelegatedPolicyOverrides(parent)
  const options = parent.options
  return {
    sessionId: header.id,
    delegationDepth: delegationDepthOf(parent),
    ...(options.provider !== undefined ? { provider: options.provider } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(overrides.sandboxMode !== undefined ? { sandboxMode: overrides.sandboxMode } : {}),
    ...(overrides.approvalPolicy !== undefined ? { approvalPolicy: overrides.approvalPolicy } : {}),
  }
}

/**
 * 一枚回执的终态接驳:ok:true = child 结局(resolve,契约闭集内);
 * ok:false = 基础设施故障(reject,code/message 透传为 RemoteSubagentError)。
 */
function settleOf(
  childId: string,
  resolve: (result: SubagentResult) => void,
  reject: (error: unknown) => void,
): ChildResultSettler {
  return (body) => {
    if (body.ok) {
      resolve({
        // 契约承诺 output 是模型面 JSON(ContentBlock[] 结构等价,承载侧经
        // readChildResult/finalAssistantOutput 选产)—— wire 边界该有的转译止于此
        output: (body.output ?? []) as SubagentResult['output'],
        ...(body.structured !== undefined ? { structured: body.structured } : {}),
        ...(body.diagnostic !== undefined ? { diagnostic: body.diagnostic } : {}),
        // 词表外不猜:缺省终局按 error 呈现(未知结局不算作 completed)
        stopReason: body.stopReason ?? 'error',
      })
      return
    }
    if (body.code === 'AGENT_HUNG' && body.recovery) { reject(new HungSubagentError(body.recovery)); return }
    reject(new RemoteSubagentError(body.message ?? `子代理基础设施故障(runId=${childId})`, body.code ?? 'internal'))
  }
}

/**
 * Continuation has no caller supplied request id, so derive one from the
 * immutable request identity.  The UUID is stable across retries and process
 * restarts, while different prompts/workspaces still create different child
 * runs.  It is deliberately separate from the source child id.
 */
function continuationChildId(sourceChildId: string, request: ResolvedSubagentStartRequest, realm: string, adapterId?: string, ownerUserId?: string,
  projectBindings: readonly ProjectWorkspaceBinding[] = [], requiredAdapterCapabilities: readonly AdapterCapability[] = []): string {
  const digest = createHash('sha256').update(JSON.stringify([
    'lumo-adapter-continuation-v1', realm, sourceChildId, String(request.parent.session.header.id), request.cwd,
    request.label ?? '', request.prompt, adapterId ?? '', ownerUserId ?? '',
    projectBindings.filter(binding => binding.realm === realm)
      .map(({ realm, projectId, repository, revision, workspaceRoot }) => [realm, projectId, repository, revision, workspaceRoot]),
    [...requiredAdapterCapabilities].sort(),
  ])).digest('hex')
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-${((Number.parseInt(digest.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0')}${digest.slice(18, 20)}-${digest.slice(20, 32)}`
}

function continuationRequestKey(sourceChildId: string, request: ResolvedSubagentStartRequest, realm: string, adapterId?: string,
  ownerUserId?: string, projectBindings: readonly ProjectWorkspaceBinding[] = [], requiredAdapterCapabilities: readonly AdapterCapability[] = []): string {
  return `${sourceChildId}:${continuationChildId(sourceChildId, request, realm, adapterId, ownerUserId, projectBindings, requiredAdapterCapabilities)}`
}

/** 远端执行句柄，dispose 幂等（与 subprocessRunHandle 同款记忆化）。 */
function remoteRunHandle(id: string, result: Promise<SubagentResult>, stop: () => Promise<void>): SubagentRun {
  let disposal: Promise<void> | undefined
  return {
    id: SessionId(id),
    result,
    dispose(): Promise<void> {
      // Share concurrent attempts and cache success. Failed transmission may
      // be retried against the same assignment and correlation ID.
      return (disposal ??= stop().catch(error => { disposal = undefined; throw error }))
    },
  }
}

/** assembleRemote:回执表 + 回调 server + provider 的胶水(测试 harness 与插件 apply 共用)。 */
export interface RemoteAssembly {
  readonly provider: RemoteSubagentProvider
  /** 回调接收 server(未 listen;由调用方起停 —— 插件 ctx.effect / 测试 harness)。 */
  readonly server: Server
}

export function assembleRemote(config: RemoteConfig, receipts?: CallbackInbox): RemoteAssembly {
  const pending = new Map<string, PendingEntry>()
  const server = createCallbackServer({
    pending,
    realm: config.realm,
    receipts,
    reportTerminal: (body, attempt, nodeId) => {
      if (!attempt || !nodeId) throw new RemoteSubagentError('Callback assignment identity is missing', 'RESULT_IDENTITY_MISSING')
      return confirmRemoteReceipt({ base: config.schedulerUrl.replace(/\/+$/, ''), controlPlaneToken: config.controlPlaneToken,
        realm: config.realm, childId: body.runId, attempt, nodeId }, body)
    },
  })
  return { provider: new RemoteSubagentProvider(config, pending, 'lumo-remote', receipts), server }
}
