/**
 * SeamProxy 客户端：把本地 seam 调用透明转给远端 Provider（§4.1 的「桥」）。
 *
 * 它是 **Proxy 不是网关**：不做治理，只做发现 + 负载均衡 + 熔断 + 重试。
 * 鉴权在远端 Provider 侧（realm/roles 随调用传过去，由 Provider 强制过滤），
 * 与本地 Provider 的判定完全一致 —— 换成远程不该改变安全边界。
 */
import { Balancer, type EndpointHealth } from './balancer.ts'
import { authenticatedKnowledgeRequest, type AuthenticatedKnowledgeRequest, type KnowledgeHit, type KnowledgeQueryPrincipal } from '../../../shared/seam-contracts/knowledge.ts'
import { assertMemoryRankRequest, type AuthenticatedMemoryRankRequest, type MemoryRankHit } from '../../../shared/seam-contracts/knowledge-memory.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { Agent, request as httpsRequest } from 'node:https'
import {
  RemoteSeamError,
  codeForStatus,
  isIdempotent,
  type SeamResponse,
} from '../../../shared/seam-contracts/remote.ts'
import {
  NO_TURN,
  TurnCallBudget,
  type BudgetMode,
  type BudgetViolation,
} from '../../../shared/seam-contracts/turn-budget.ts'
import {
  assertIdentityAssertionConfig,
  issueIdentityAssertion,
  SEAM_IDENTITY_AUDIENCE,
} from '../../../shared/seam-contracts/identity.ts'
import {
  assertMutualTLSEndpoint,
  ReloadingMutualTLSCredentials,
  type MutualTLSCredentials,
  type MutualTLSFileConfig,
} from '../../../shared/seam-contracts/mtls.ts'

export interface SeamProxyConfig {
  /** 远端 seam host 地址列表（静态；Nacos 发现时经 setEndpoints 热更新） */
  endpoints: string[]
  /** 调用者身份，随每次调用透传给远端 Provider */
  realm: string
  userId?: string
  /** 受限运行身份拥有的角色；配置签名身份时必填。 */
  roles?: string[]
  /** 与 seam-host 共享的断言密钥。配置后不再发送可伪造的身份头。 */
  identityAssertionSecret?: string
  identityAssertionKid?: string
  /** 启用后只向 HTTPS mTLS Host 调用，并定期从绝对文件路径重载 Secret volume。 */
  tls?: MutualTLSFileConfig
  /** 本 realm 的 seam 共享令牌（远端 host 配了 tokens 时必填） */
  token?: string
  /** 单次调用超时 ms（默认 15s） */
  timeoutMs?: number
  /** 可重试方法的最大尝试次数（含首次；默认 3） */
  maxAttempts?: number
  /** 熔断：连续失败阈值 / 打开时长 */
  failureThreshold?: number
  openForMs?: number
  /** 闸 C：每 turn 调用预算模式，缺省 `warn`（超预算是性能回归，不是安全事故） */
  budgetMode?: BudgetMode
  onBudgetViolation?: (v: BudgetViolation) => void
}

interface TurnScope {
  turn: string
  budget: TurnCallBudget
  signal?: AbortSignal
}

interface TLSAgent {
  credentials: MutualTLSCredentials
  agent: Agent
  pending: number
}

export class SeamProxyClient {
  private readonly balancer: Balancer
  private readonly timeoutMs: number
  private readonly maxAttempts: number
  private readonly realm: string
  private readonly userId: string
  private readonly roles: readonly string[]
  private readonly identityAssertionSecret: string | undefined
  private readonly tls: ReloadingMutualTLSCredentials | undefined
  private readonly token: string | undefined
  private readonly budget: TurnCallBudget
  private readonly scope = new AsyncLocalStorage<TurnScope>()
  private readonly sessions = new WeakMap<object, TurnCallBudget>()
  private readonly budgetOptions: ConstructorParameters<typeof TurnCallBudget>[0]
  private readonly identityAssertionKid?: string
  private readonly shutdown = new AbortController()
  private pool?: TLSAgent

  constructor(config: SeamProxyConfig) {
    this.balancer = new Balancer({
      endpoints: config.endpoints,
      failureThreshold: config.failureThreshold,
      openForMs: config.openForMs,
    })
    this.timeoutMs = config.timeoutMs ?? 15_000
    this.maxAttempts = Math.max(config.maxAttempts ?? 3, 1)
    this.realm = config.realm
    this.userId = config.userId ?? 'system'
    this.roles = [...(config.roles ?? [])]
    this.identityAssertionSecret = config.identityAssertionSecret || undefined
    this.identityAssertionKid = config.identityAssertionKid
    if (this.identityAssertionKid !== undefined && !this.identityAssertionSecret) throw new Error('seam-proxy: kid requires signed identity')
    if (this.identityAssertionSecret !== undefined && this.roles.length === 0) {
      throw new Error('seam-proxy: signed identity requires at least one role')
    }
    if (this.identityAssertionSecret !== undefined) {
      assertIdentityAssertionConfig({ audience: SEAM_IDENTITY_AUDIENCE, secret: this.identityAssertionSecret, kid: this.identityAssertionKid })
    }
    this.tls = config.tls === undefined ? undefined : new ReloadingMutualTLSCredentials(config.tls)
    if (this.tls !== undefined) config.endpoints.forEach(assertMutualTLSEndpoint)
    this.token = config.token
    this.budgetOptions = { mode: config.budgetMode, onViolation: config.onBudgetViolation }
    this.budget = new TurnCallBudget(this.budgetOptions)
  }

  /** Compatibility entry point for sequential callers. Middleware uses runWithTurn. */
  setTurn(turn: string): void {
    this.scope.enterWith({ turn: turn || NO_TURN, budget: this.budget, signal: this.scope.getStore()?.signal })
  }

  async runWithTurn<T>(turn: string, next: () => Promise<T>, signal?: AbortSignal, session?: object): Promise<T> {
    const parent = this.scope.getStore()
    const key = turn || NO_TURN
    // Session-local history also survives gaps between sequential tools in a
    // turn, without retaining completed Session instances in a global map.
    let budget = parent?.turn === key ? parent.budget : this.budget
    if (session && turn) {
      budget = this.sessions.get(session) ?? new TurnCallBudget(this.budgetOptions)
      this.sessions.set(session, budget)
    }
    const release = budget.retain(key)
    try {
      return await this.scope.run({ turn: key, budget, signal: combine(parent?.signal, signal) }, next)
    } finally { release() }
  }

  close(): void {
    this.shutdown.abort(new Error('seam-proxy closed'))
    if (this.pool?.pending === 0) this.pool.agent.destroy()
    this.pool = undefined
  }

  setEndpoints(urls: string[]): void {
    if (this.tls !== undefined) urls.forEach(assertMutualTLSEndpoint)
    this.balancer.setEndpoints(urls)
  }

  health(): EndpointHealth[] {
    return this.balancer.health()
  }

  /** 用签名调用身份收束远程查询的角色声明，避免 Consumer 的静态配置扩大权限。 */
  callerRoles(): string[] {
    return [...this.roles]
  }

  /**
   * 发一次 seam 调用。
   *
   * 重试只发生在两个条件同时成立时：方法在幂等白名单内，且失败是
   * 「没拿到语义结果」类（unavailable/timeout）。远端已经开始执行并返回了
   * 业务错误的情况绝不重试 —— 那是重复副作用的来源。
   */
  async call(seam: string, method: string, args: unknown[], signal?: AbortSignal): Promise<unknown> {
    return this.invoke(seam, method, args, undefined, signal)
  }

  /** Separate signed read requests never mutate the deployment caller identity.
   * This is intentionally limited to the authenticated published-query seam. */
  async queryKnowledgeAs(principal: KnowledgeQueryPrincipal, request: AuthenticatedKnowledgeRequest, signal: AbortSignal): Promise<KnowledgeHit[]> {
    if (!this.identityAssertionSecret || principal.realm !== this.realm) throw new RemoteSeamError('forbidden', 'knowledge: current user queries require same-realm signed identity')
    const query = authenticatedKnowledgeRequest(principal, request)
    return this.invoke('knowledge', 'query', [query], { realm: query.realm, userId: query.userId!, roles: [...query.roles] }, signal) as Promise<KnowledgeHit[]>
  }

  async rankMemoriesAs(principal: KnowledgeQueryPrincipal, request: AuthenticatedMemoryRankRequest, signal: AbortSignal): Promise<MemoryRankHit[]> {
    if (!this.identityAssertionSecret || principal.realm !== this.realm) throw new RemoteSeamError('forbidden', 'knowledge: memory ranking requires same-realm signed identity')
    const input = { ...request, realm: principal.realm, userId: principal.userId, roles: [...principal.roles] }
    assertMemoryRankRequest(input)
    return this.invoke('knowledge', 'rankMemoryCandidates', [input], { realm: input.realm, userId: input.userId, roles: input.roles }, signal) as Promise<MemoryRankHit[]>
  }

  private async invoke(seam: string, method: string, args: unknown[], identity?: KnowledgeQueryPrincipal, signal?: AbortSignal): Promise<unknown> {
    const current = this.scope.getStore()
    signal = combine(this.shutdown.signal, combine(current?.signal, signal))!
    signal.throwIfAborted()
    // 闸 C：记一次**逻辑调用**，不是一次网络往返。重试不计数 —— 计了的话一段抖动的
    // 网络就会触发预算告警，把网络问题记到组件粒度的头上，而这个闸测的是组件粒度。
    //
    // enforce 模式下这里会抛。翻译成 forbidden：不可重试、不计入熔断（远端是健康的，
    // 是本地策略拒绝的），且语义上「调用方的问题不是节点故障」正好对上。
    try {
      (current?.budget ?? this.budget).record(seam, current?.turn ?? NO_TURN)
    } catch (e) {
      throw new RemoteSeamError('forbidden', e instanceof Error ? e.message : String(e))
    }

    const retryable = isIdempotent(seam, method)
    const attempts = retryable ? this.maxAttempts : 1
    const failed = new Set<string>()
    let last: RemoteSeamError | undefined
    for (let i = 0; i < attempts; i++) {
      signal?.throwIfAborted()
      // Reserve only the endpoint we are about to call. Preselecting a retry
      // list would reserve half-open probes that might never be sent.
      const lease = this.balancer.acquire(failed)
      if (!lease) throw last ?? new RemoteSeamError('unavailable', `seam ${seam}: 所有远端端点均已熔断或正在探测`)
      const endpoint = lease.url
      try {
        const value = await this.send(endpoint, seam, method, args, identity, signal)
        signal?.throwIfAborted()
        lease.succeed()
        return value
      } catch (e) {
        if (signal?.aborted) { lease.release(); signal.throwIfAborted() }
        const err = e instanceof RemoteSeamError
          ? e
          : new RemoteSeamError('internal', String(e), endpoint)
        if (err.countsAsFailure) lease.fail()
        else lease.succeed() // 越权/参数错说明节点是活的
        if (!err.retryable || !retryable) throw err
        failed.add(endpoint)
        if (!this.balancer.hasCandidate(failed)) throw err
        last = err
        // 指数退避，避免故障期把远端打得更死
        if (i < attempts - 1) {
          try { await delay(Math.floor(50 * 2 ** i * (0.5 + Math.random())), undefined, { signal }) }
          catch (error) { signal.throwIfAborted(); throw error }
        }
      }
    }
    throw last ?? new RemoteSeamError('internal', `seam ${seam}.${method}: 重试耗尽`)
  }

  private async send(endpoint: string, seam: string, method: string, args: unknown[], identity?: KnowledgeQueryPrincipal, signal?: AbortSignal): Promise<unknown> {
    const headers = seamRequestHeaders({
      realm: identity?.realm ?? this.realm,
      userId: identity?.userId ?? this.userId,
      roles: [...(identity?.roles ?? this.roles)],
      token: this.token,
      identityAssertionSecret: this.identityAssertionSecret,
      identityAssertionKid: this.identityAssertionKid,
    })

    const url = `${endpoint}/seam/${encodeURIComponent(seam)}/${encodeURIComponent(method)}`
    const body = JSON.stringify({ seam, method, args })
    const result = this.tls === undefined
      ? await plainRequest(url, headers, body, this.timeoutMs, endpoint, signal)
      : await this.secureRequest(url, headers, body, this.tls.get(), endpoint, signal)

    let payload: SeamResponse
    try { payload = JSON.parse(result.body) as SeamResponse } catch {
      throw new RemoteSeamError(codeForStatus(result.status),
        `远端返回非 JSON（HTTP ${result.status}）`, endpoint)
    }
    if (!payload.ok) {
      throw new RemoteSeamError(payload.code, payload.message, endpoint)
    }
    if (result.status < 200 || result.status >= 300) {
      // ok:true 却是错误状态码 —— 协议不一致，宁可失败也不接受歧义结果
      throw new RemoteSeamError(codeForStatus(result.status),
        `远端响应自相矛盾（HTTP ${result.status} 但 ok=true）`, endpoint)
    }
    return payload.value
  }

  private async secureRequest(url: string, headers: Record<string, string>, body: string, credentials: MutualTLSCredentials, endpoint: string, signal?: AbortSignal): Promise<HTTPResult> {
    if (this.pool?.credentials !== credentials) {
      const previous = this.pool
      this.pool = { credentials, agent: new Agent({ keepAlive: true, maxFreeSockets: 8 }), pending: 0 }
      if (previous?.pending === 0) previous.agent.destroy()
    }
    const pool = this.pool
    pool.pending++
    try {
      return await mutualTLSRequest(url, headers, body, this.timeoutMs, pool, endpoint, signal)
    } finally {
      if (--pool.pending === 0 && pool !== this.pool) pool.agent.destroy()
    }
  }
}

interface HTTPResult { status: number; body: string }

async function plainRequest(
  url: string, headers: Record<string, string>, body: string, timeoutMs: number, endpoint: string, signal?: AbortSignal,
): Promise<HTTPResult> {
  try {
    const timeout = AbortSignal.timeout(timeoutMs)
    const res = await fetch(url, { method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout, headers, body })
    return { status: res.status, body: await res.text() }
  } catch (e) {
    const timedOut = e instanceof Error && e.name === 'TimeoutError'
    throw new RemoteSeamError(timedOut ? 'timeout' : 'unavailable', String(e), endpoint)
  }
}

function mutualTLSRequest(
  rawURL: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  { credentials: tls, agent }: TLSAgent,
  endpoint: string,
  signal?: AbortSignal,
): Promise<HTTPResult> {
  assertMutualTLSEndpoint(rawURL)
  const url = new URL(rawURL)
  const timeout = AbortSignal.timeout(timeoutMs)
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
      method: 'POST', headers, agent, ca: tls.ca, cert: tls.cert, key: tls.key,
      servername: tls.serverName ?? url.hostname, rejectUnauthorized: true, minVersion: 'TLSv1.2', signal: combine(timeout, signal),
    }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      response.on('error', error => reject(new RemoteSeamError(timeout.aborted ? 'timeout' : 'unavailable', String(error), endpoint)))
    })
    request.on('error', (e) => {
      const timedOut = timeout.aborted
      reject(new RemoteSeamError(timedOut ? 'timeout' : 'unavailable', String(e), endpoint))
    })
    request.end(body)
  })
}

/**
 * 生成一次出站调用的身份头。带签名的模式有意不携带 X-Lumo-Realm/User：
 * Host 不能同时接受可信声明和可由任意 RPC 客户端伪造的回退字段。
 */
export function seamRequestHeaders(config: Pick<SeamProxyConfig,
  'realm' | 'userId' | 'roles' | 'token' | 'identityAssertionSecret' | 'identityAssertionKid'>): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const userId = config.userId ?? 'system'
  const secret = config.identityAssertionSecret || undefined
  if (secret === undefined) {
    headers['X-Lumo-Realm'] = config.realm
    headers['X-Lumo-User'] = userId
  } else {
    const roles = config.roles ?? []
    if (roles.length === 0) throw new Error('seam-proxy: signed identity requires at least one role')
    Object.assign(headers, issueIdentityAssertion({ realm: config.realm, userId, roles }, {
      audience: SEAM_IDENTITY_AUDIENCE,
      secret, kid: config.identityAssertionKid,
    }))
  }
  if (config.token) headers['X-Lumo-Seam-Token'] = config.token
  return headers
}

function combine(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (!a || a === b) return b
  return b ? AbortSignal.any([a, b]) : a
}
