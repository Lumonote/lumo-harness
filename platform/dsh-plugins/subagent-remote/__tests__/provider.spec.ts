import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import SubagentRuntime, { SUBAGENT_DESCRIPTOR_VERSION } from '@deepseek-ai/dsh-subagent'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { ResolvedSubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import PtcWorkflowEngine from '../../../../deepseek-harness/packages/workflow/workflow-ptc/src/index.ts'
import { fakeParent as workflowParent, mountWorkflowRuntime } from '../../../../deepseek-harness/packages/workflow/workflow-ptc/tests/setup.ts'
import { SeamError } from '../../../shared/seam-contracts/errors.ts'
import { assertStartChildRequest } from '../../../shared/seam-contracts/subagent-host.ts'
import type { ChildResultBody, StartChildRequest } from '../../../shared/seam-contracts/subagent-host.ts'
import type { CallbackInbox, CallbackRegistration, CallbackReceipt } from '../../../shared/subagent-receipts.ts'
import { ReceiptConflictError } from '../../../shared/subagent-receipts.ts'
import type { PlacementRecovery } from '../src/placement-recovery.ts'
import type { JobControlSeam } from '../../../shared/seam-contracts/job-virtualization.ts'
import { registerSubagentRemote } from '../src/index.ts'
import { assembleRemote } from '../src/provider.ts'
import type { RemoteSubagentProvider } from '../src/provider.ts'
import { RemoteSubagentError } from '../src/error.ts'
import { SessionMeterRegistry, type SessionMeterScope } from '../../../shared/seam-contracts/meter-attribution.ts'
import { REMOTE_HANDOFF_EVENT, type HandoffNotice } from '../../../shared/seam-contracts/run-tree.ts'

/**
 * 三 mock server 全真 HTTP(不 mock fetch):
 * fake scheduler(放置/终态)、fake host(start/stop,承载侧 wire 真校验)、
 * provider 自带的进程内回调 server(回调 server 也经真端口 POST)。
 * parent Agent 用 dsh service.spec 同款轻量假件(provider 只读 4 个字段)。
 */

interface RecordedCall {
  headers: IncomingMessage['headers']
  body: Record<string, unknown>
}

interface Harness {
  provider: RemoteSubagentProvider
  sched: Server
  schedCalls: { placements: RecordedCall[]; results: RecordedCall[]; cancellations: RecordedCall[] }
  host: Server
  hostCalls: { starts: RecordedCall[]; stops: RecordedCall[] }
  assembly: ReturnType<typeof assembleRemote>
  close(): Promise<void>
}

interface SetupOptions {
  meteringScope?: SessionMeterScope
  hungRetryLimit?: number
  /** 放置应答;缺省 201 { node_id: 'N1', attempt: 1 }(与 domain.Placement 的 JSON 契约一致 —— 两个字段都非 omitempty)。 */
  poll?: (childId?: string) => Record<string, unknown>
  schedule?: (childId?: string) => { status: number; body: Record<string, unknown> }
  placement?: (childId: string) => { status: number; body: Record<string, unknown> } | undefined
  /** 承载节点期望的令牌;缺省 't0k'。置于预期之外(hostTokens 覆写)即 403 场景。 */
  hostExpects?: string
  /** provider 的 hostTokens 表;缺省 { N1: 't0k' }。 */
  nodeTokens?: Record<string, string>
  /** Present means dispose must use the global job-control mailbox, not HTTP stop. */
  jobControl?: JobControlSeam
  beforeStartAck?: (request: StartChildRequest) => Promise<void>
  beforeCancelAck?: (childId: string) => Promise<number>
  adapterContinuable?: boolean
  adapterId?: string
  ownerUserId?: string
  receipts?: CallbackInbox
  placementRecovery?: PlacementRecovery
}

const all: Array<{ close(): Promise<void> }> = []
afterEach(async () => {
  for (const h of all.splice(0)) {
    await h.close()
  }
})

async function setup(opts: SetupOptions = {}): Promise<Harness> {
  const schedCalls = { placements: [] as RecordedCall[], results: [] as RecordedCall[], cancellations: [] as RecordedCall[] }
  const hostCalls = { starts: [] as RecordedCall[], stops: [] as RecordedCall[] }
  const hostExpects = opts.hostExpects ?? 't0k'

  const sched = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://scheduler.invalid')
      if (req.method === 'POST' && url.pathname === '/v1/placements') {
        const body = await readJson(req)
        schedCalls.placements.push({ headers: req.headers, body })
        const reply = opts.schedule?.(String(body.task_id)) ?? { status: 201, body: { node_id: 'N1', attempt: 1 } }
        json(res, reply.status, reply.body)
        return
      }
      if (req.method === 'GET' && url.pathname.startsWith('/v1/placements/')) {
        const childId = decodeURIComponent(url.pathname.slice('/v1/placements/'.length))
        const placement = opts.placement?.(childId)
        if (opts.placement && !placement) json(res, 404, { error: 'not-found' })
        else json(res, placement?.status ?? 200, placement?.body ?? opts.poll?.(childId) ?? { state: 'PLACED', node_id: 'N1', attempt: 1 })
        return
      }
      if (req.method === 'POST' && url.pathname.endsWith('/cancel')) {
        schedCalls.cancellations.push({ headers: req.headers, body: await readJson(req) })
        const status = await opts.beforeCancelAck?.(decodeURIComponent(url.pathname.split('/')[3]!))
        json(res, status ?? 200, { state: 'ABORTED' })
        return
      }
      if (req.method === 'POST' && /^\/v1\/tasks\/[^/]+\/result$/.test(url.pathname)) {
        const body = await readJson(req)
        schedCalls.results.push({ headers: req.headers, body })
        json(res, 200, { task_id: decodeURIComponent(url.pathname.split('/')[3]!), realm: req.headers['x-lumo-realm'], ...body })
        return
      }
      json(res, 404, { error: 'not-found', message: '未知路由' })
    })().catch(() => {
      /* 测试基础设施的兜底;断言自会失败 */
    })
  })
  await listen(sched, 0)

  const host = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://host.invalid')
      if (req.method === 'POST' && (url.pathname === '/subagent/start' || url.pathname === '/subagent/stop')) {
        const body = await readJson(req)
        // 计数先行(含被拒请求 —— 用例 2/3 按「fetch 是否达 host」断言)
        if (url.pathname === '/subagent/start') {
          hostCalls.starts.push({ headers: req.headers, body })
        } else {
          hostCalls.stops.push({ headers: req.headers, body })
        }
        const realm = header(req, 'x-lumo-realm')
        const token = header(req, 'x-lumo-seam-token')
        if (realm !== 'dev' || token !== hostExpects) {
          json(res, 403, { ok: false, code: 'forbidden', message: `realm ${realm} 的 seam 令牌校验失败` })
          return
        }
        if (url.pathname === '/subagent/start') {
          await opts.beforeStartAck?.(body as StartChildRequest)
          json(res, 200, { ok: true, childId: body.childId })
        } else {
          json(res, 200, { ok: true })
        }
        return
      }
      json(res, 404, { ok: false, code: 'invalid', message: '未知路由' })
    })().catch(() => {
      /* 同上 */
    })
  })
  await listen(host, 0)

  // TOCTOU 消除(评审 Minor ④):不再 freePort → 再 listen 的放开窗口 —— listen(0)
  // 由内核直接分配端口;provider 现读 config.callbackPort(见 RemoteSubagentProvider),
  // listen 之后回填真实端口,回调 server 与 provider 的 callbackPort 两处同源。
  // 契约面 RemoteConfig.callbackPort 是 readonly(装配完不该被外部写)—— 回填属
  // 装配中段,故先以可变底稿构造、交 assembleRemote 时按契约只读;provider 持同一
  // 引用,回填即生效(终审 M1:消除 TS2540 的 readonly 赋值)。
  const config = {
    schedulerUrl: baseOf(sched),
    nodeUrls: { N1: baseOf(host), N2: baseOf(host), N3: baseOf(host) },
    hostTokens: opts.nodeTokens ?? { N1: 't0k', N2: 't0k', N3: 't0k' },
    hungRetryLimit: opts.hungRetryLimit,
    adapterContinuable: opts.adapterContinuable,
    adapterId: opts.adapterId,
    ownerUserId: opts.ownerUserId,
    placementRecovery: opts.placementRecovery,
    realm: 'dev',
    callbackPort: 0,
    callbackHost: '127.0.0.1',
    jobControl: opts.jobControl,
    meteringScope: opts.meteringScope,
    projectBindings: [{ realm: 'dev', projectId: 'test-project', repository: 'test/project', revision: 'a'.repeat(40), workspaceRoot: '/tmp' }],
  }
  const assembly = assembleRemote(config, opts.receipts)
  await listen(assembly.server, 0)
  config.callbackPort = (assembly.server.address() as AddressInfo).port
  const provider = assembly.provider

  const h: Harness = {
    provider,
    sched,
    schedCalls,
    host,
    hostCalls,
    assembly,
    async close() {
      await closeServer(assembly.server)
      await closeServer(host)
      await closeServer(sched)
    },
  }
  all.push(h)
  return h
}

function memoryPlacementRecovery(): PlacementRecovery {
  const active = new Map<string, string>()
  let nextToken = 0
  return {
    async begin(childId) {
      if (active.has(childId)) return undefined
      const token = `claim-${++nextToken}`
      active.set(childId, token)
      return token
    },
    async recordPlacement(childId, ownerToken) { return active.get(childId) === ownerToken },
    async finish(childId, ownerToken) {
      if (active.get(childId) !== ownerToken) return false
      active.delete(childId)
      return true
    },
    async cancel(childId, _placement, ownerToken) {
      if (active.get(childId) === ownerToken) active.delete(childId)
    },
  }
}

function memoryContinuationIdentity() {
  const ids = new Map<string, string>()
  return {
    async reserveContinuation(_realm: string, key: string, candidate: string) {
      const childId = ids.get(key) ?? candidate
      ids.set(key, childId)
      return childId
    },
    async rotateContinuation(_realm: string, key: string, expected: string, replacement: string) {
      if (ids.get(key) === expected) ids.set(key, replacement)
      return ids.get(key)!
    },
  }
}

async function peerProvider(h: Harness, receipts: CallbackInbox, placementRecovery: PlacementRecovery): Promise<RemoteSubagentProvider> {
  const config = {
    schedulerUrl: baseOf(h.sched),
    nodeUrls: { N1: baseOf(h.host), N2: baseOf(h.host) },
    hostTokens: { N1: 't0k', N2: 't0k' },
    adapterContinuable: true,
    adapterId: 'codex',
    ownerUserId: 'owner',
    placementRecovery,
    realm: 'dev',
    callbackPort: 0,
    callbackHost: '127.0.0.1',
    projectBindings: [{ realm: 'dev', projectId: 'test-project', repository: 'test/project', revision: 'a'.repeat(40), workspaceRoot: '/tmp' }],
  }
  const assembly = assembleRemote(config, receipts)
  await listen(assembly.server, 0)
  config.callbackPort = (assembly.server.address() as AddressInfo).port
  all.push({ close: async () => { await assembly.provider.close(); await closeServer(assembly.server) } })
  return assembly.provider
}

/** 从 recorded StartChildRequest 取回调 URL(真 host 行为:deliverCallback 原样 POST)。 */
function callbackUrlOf(h: Harness): string {
  const start = h.hostCalls.starts[0]!
  return (start.body as StartChildRequest).callbackUrl
}

/** 向 provider 的回调 server POST 一枚 ChildResultBody(承载侧 deliverCallback 同款)。 */
async function postCallback(h: Harness, body: ChildResultBody, url = callbackUrlOf(h)): Promise<number> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return res.status
}

/** 1000ms 内未结集视为 pending(「run 不 resolve」语义断言共用;150ms 在慢机上
 * 是"足够久才叫 pending"的脆弱假设 —— 评审 Minor ⑥ 放宽至 1s)。 */
function settleVerdict(result: Promise<unknown>): Promise<string> {
  return Promise.race([
    result.then(() => 'resolved', () => 'rejected'),
    new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 1000)),
  ])
}

function waitFor<T>(read: () => T | undefined, label: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tick = () => {
      const value = read()
      if (value !== undefined) return resolve(value)
      if (Date.now() > deadline) return reject(new Error(`等待超时: ${label}`))
      setTimeout(tick, 10)
    }
    tick()
  })
}

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.()
  return new Promise((resolve) => server.close(() => resolve()))
}

function baseOf(server: Server): string {
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function header(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name]
  const value = Array.isArray(raw) ? raw[0] : raw
  return value && value.length > 0 ? value : undefined
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
      } catch (e) {
        reject(e)
      }
    })
    req.on('error', reject)
  })
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/** dsh service.spec 同款轻量假 parent:只长 provider 读到的字段(session.header/options/ctx)。 */
function fakeParent(): Agent {
  return {
    id: SessionId('parent-sess'),
    options: { provider: 'mock', model: 'mock', maxTokens: 4096, subagentDepth: 2 },
    session: {
      header: { id: SessionId('parent-sess'), delegationDepth: 2 },
      events: [],
    },
    ctx: new Context(),
  } as unknown as Agent
}

function startRequest(): ResolvedSubagentStartRequest {
  return {
    label: 'child task',
    prompt: [{ type: 'text', text: 'child 任务' }],
    parent: fakeParent(),
    signal: new AbortController().signal,
    cwd: '/tmp',
  }
}

describe('subagent-remote —— 父侧跨节点 provider', () => {
  it('transports only an opaque trusted metering grant and rejects authority revoked during placement', async () => {
    const issued: unknown[] = []
    const id = '12345678-1234-1234-1234-123456789abc'
    const scope = new SessionMeterRegistry({ issue: async (...args) => { issued.push(args); return { id } }, adopt: async () => { throw new Error('unused') }, assertActive: async () => {}, release: async () => {} })
    const release = scope.bind('parent-sess', { context: { userId: 'alice', projectId: 'project', agentId: 'a', componentId: 'c', feature: 'f' }, traceId: 'trace' })
    const h = await setup({ meteringScope: scope })
    await h.provider.start(startRequest())
    expect(h.hostCalls.starts[0]?.body.meteringDelegation).toEqual({ id })
    expect(issued).toHaveLength(1)
    expect(JSON.stringify(h.hostCalls.starts[0]?.body)).not.toContain('budgetScopeRef')
    const revoked = await setup({ meteringScope: scope, schedule: () => { void release(); return { status: 201, body: { node_id: 'N1', attempt: 1 } } } })
    await expect(revoked.provider.start(startRequest())).rejects.toThrow('revoked')
    expect(revoked.hostCalls.starts).toHaveLength(0)
  })

  it('FlowEngine agent() 经 ctx.subagents 扇出到 lumo-remote，而非默认 spawn', async () => {
    const h = await setup()
    const ctx = new Context()
    all.push({ async close() { await ctx.fiber.dispose() } })
    await mountWorkflowRuntime(ctx, { cwd: '/tmp' })
    provideWorkingDirectoryFixture(ctx, '/tmp')
    await ctx.plugin(SubagentRuntime)
    ctx.subagents.registerProvider(h.provider)
    await ctx.plugin(PtcWorkflowEngine, { provider: 'lumo-remote', maxConcurrentAgents: 1 })

    const flow = ctx.workflowEngine.start({
      meta: { name: 'remote-fanout', description: 'one remotely placed child' },
      script: "return await agent('inspect remote node')",
      parent: await workflowParent(ctx),
    })
    const hostStart = await Promise.race([
      waitFor(() => h.hostCalls.starts[0], 'FlowEngine child reaches remote host', 25_000),
      flow.result.then(result => { throw new Error(`workflow ended before remote dispatch: ${JSON.stringify(result)}`) }),
    ])
    expect(hostStart.body).toMatchObject({
      prompt: [{ type: 'text', text: 'inspect remote node' }],
      descriptor: { provider: 'lumo-remote', mode: 'one-shot' },
    })
    const childId = String((hostStart.body as StartChildRequest).childId)
    expect(await postCallback(h, {
      runId: childId,
      ok: true,
      output: [{ type: 'text', text: 'remote answer' }],
      stopReason: 'completed',
    })).toBe(200)
    await expect(flow.result).resolves.toMatchObject({
      stopReason: 'completed',
      value: 'remote answer',
      agentsStarted: 1,
    })
    await flow.dispose()
  }, 30_000)

  it('preserves an early failed callback before host start acknowledges without an unhandled rejection', async () => {
    let startPublished = false
    let callbackStatus: number | undefined
    const h = await setup({ beforeStartAck: async request => {
      const response = await fetch(request.callbackUrl, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runId: request.childId, ok: false, code: 'HOST_PROCESS_LOST', message: 'previous host boot stopped' }) })
      callbackStatus = response.status
      expect(startPublished).toBe(false)
      // An event-loop turn before publishing the handle exposes a missing
      // rejection observer to Vitest's unhandled-rejection guard.
      await new Promise<void>(resolve => setTimeout(resolve, 20))
    } })
    const run = await h.provider.start(startRequest())
    startPublished = true
    expect(callbackStatus).toBe(200)
    await expect(run.result).rejects.toBeInstanceOf(RemoteSubagentError)
    await expect(run.result).rejects.toMatchObject({ code: 'HOST_PROCESS_LOST' })
    expect(h.schedCalls.results[0]?.body).toEqual({ state: 'FAILED', attempt: 1, node_id: 'N1' })
  })

  it('gives identical adapter continuation retries one durable child identity', async () => {
    const rows = new Map<string, CallbackRegistration>()
    const continuationIdentity = memoryContinuationIdentity()
    const receipts: CallbackInbox = {
      ...continuationIdentity,
      register: vi.fn(async (_realm, runId, registration) => {
        const old = rows.get(runId)
        if (old && JSON.stringify(old) !== JSON.stringify(registration)) throw new Error('receipt conflict')
        rows.set(runId, structuredClone(registration))
      }),
      get: vi.fn(async (_realm, runId) => rows.get(runId)),
      put: vi.fn(async (_realm, receipt: CallbackReceipt) => {
        const old = rows.get(receipt.body.runId)
        if (old?.body && JSON.stringify(old.body) !== JSON.stringify(receipt.body)) throw new Error('receipt conflict')
        rows.set(receipt.body.runId, structuredClone(receipt))
      }),
    }
    const placementRecovery = memoryPlacementRecovery()
    const h = await setup({ receipts, placementRecovery, adapterContinuable: true, adapterId: 'codex', ownerUserId: 'owner' })
    const first = await h.provider.start(startRequest())
    const firstStart = h.hostCalls.starts[0]!.body as StartChildRequest
    await expect(postCallback(h, { runId: firstStart.childId, ok: true, output: [{ type: 'text', text: 'first' }], stopReason: 'completed', adapterSession: { id: '12345678-1234-4234-8234-123456789abc', resumable: true } }, firstStart.callbackUrl)).resolves.toBe(200)

    const one = h.provider.continueAdapter(String(first.id), startRequest())
    const two = h.provider.continueAdapter(String(first.id), startRequest())
    expect(one).toBe(two)
    const continuation = await one
    expect(h.schedCalls.placements).toHaveLength(2)
    expect(h.hostCalls.starts).toHaveLength(2)
    expect(String(continuation.id)).not.toBe(String(first.id))
    expect(h.hostCalls.starts[1]!.body.childId).toBe(String(continuation.id))

    const continuationStart = h.hostCalls.starts[1]!.body as StartChildRequest
    await expect(postCallback(h, { runId: continuationStart.childId, ok: true, output: [{ type: 'text', text: 'continued' }], stopReason: 'completed', adapterSession: { id: '12345678-1234-4234-8234-123456789abc', resumable: true } }, continuationStart.callbackUrl)).resolves.toBe(200)
    await expect(continuation.result).resolves.toMatchObject({ output: [{ type: 'text', text: 'continued' }], stopReason: 'completed' })

    // A retry after the durable continuation receipt exists reattaches instead
    // of creating a third placement.
    const afterRestart = await h.provider.continueAdapter(String(first.id), startRequest())
    expect(String(afterRestart.id)).toBe(String(continuation.id))
    expect(h.schedCalls.placements).toHaveLength(2)
    await expect(afterRestart.result).resolves.toMatchObject({ stopReason: 'completed' })
  })

  it('reattaches a continuation winner across provider processes without cancelling its placement', async () => {
    const rows = new Map<string, CallbackRegistration>()
    const continuationIdentity = memoryContinuationIdentity()
    const receipts: CallbackInbox = {
      ...continuationIdentity,
      register: vi.fn(async (_realm, runId, registration) => {
        const old = rows.get(runId)
        if (old) throw new ReceiptConflictError()
        rows.set(runId, structuredClone(registration))
      }),
      get: vi.fn(async (_realm, runId) => rows.get(runId)),
      put: vi.fn(async (_realm, receipt: CallbackReceipt) => {
        const old = rows.get(receipt.body.runId)
        if (old?.body && JSON.stringify(old.body) !== JSON.stringify(receipt.body)) throw new ReceiptConflictError()
        rows.set(receipt.body.runId, structuredClone(receipt))
      }),
    }
    const placementRecovery = memoryPlacementRecovery()
    const h = await setup({ receipts, placementRecovery, adapterContinuable: true, adapterId: 'codex', ownerUserId: 'owner' })
    const first = await h.provider.start(startRequest())
    const firstStart = h.hostCalls.starts[0]!.body as StartChildRequest
    await expect(postCallback(h, { runId: firstStart.childId, ok: true, output: [], stopReason: 'completed', adapterSession: { id: '12345678-1234-4234-8234-123456789abc', resumable: true } }, firstStart.callbackUrl)).resolves.toBe(200)

    const peer = await peerProvider(h, receipts, placementRecovery)
    const settled = await Promise.allSettled([
      h.provider.continueAdapter(String(first.id), startRequest()),
      peer.continueAdapter(String(first.id), startRequest()),
    ])
    expect(settled.every(item => item.status === 'fulfilled')).toBe(true)
    const runs = settled.map(item => item.status === 'fulfilled' ? item.value : undefined)
    expect(runs.map(run => String(run!.id))).toHaveLength(2)
    expect(new Set(runs.map(run => String(run!.id))).size).toBe(1)
    expect(h.hostCalls.starts).toHaveLength(2)
    expect(h.schedCalls.placements).toHaveLength(2)
    expect(h.schedCalls.cancellations).toHaveLength(0)

    const continuationStart = h.hostCalls.starts[1]!.body as StartChildRequest
    await expect(postCallback(h, { runId: continuationStart.childId, ok: true, output: [], stopReason: 'completed' }, continuationStart.callbackUrl)).resolves.toBe(200)
    await Promise.all([h.provider.reconcile(), peer.reconcile()])
    await expect(Promise.all(runs.map(run => run!.result))).resolves.toEqual([
      expect.objectContaining({ stopReason: 'completed' }), expect.objectContaining({ stopReason: 'completed' }),
    ])
  })

  it('allocates a fresh continuation identity after pre-start cleanup aborted the previous placement', async () => {
    const rows = new Map<string, CallbackRegistration>()
    const continuationIds = new Map<string, string>()
    const receipts = {
      register: vi.fn(async (_realm: string, runId: string, registration: CallbackRegistration) => { rows.set(runId, structuredClone(registration)) }),
      get: vi.fn(async (_realm: string, runId: string) => rows.get(runId)),
      put: vi.fn(async (_realm: string, receipt: CallbackReceipt) => { rows.set(receipt.body.runId, structuredClone(receipt)) }),
      reserveContinuation: async (_realm: string, key: string, candidate: string) => {
        const current = continuationIds.get(key) ?? candidate
        continuationIds.set(key, current)
        return current
      },
      rotateContinuation: async (_realm: string, key: string, expected: string, replacement: string) => {
        if (continuationIds.get(key) === expected) continuationIds.set(key, replacement)
        return continuationIds.get(key)!
      },
    }
    let sourceChildId: string | undefined
    let staleContinuationId: string | undefined
    const placementRecovery = memoryPlacementRecovery()
    const h = await setup({ receipts, placementRecovery, adapterContinuable: true, adapterId: 'codex', ownerUserId: 'owner',
      schedule: childId => {
        if (!sourceChildId) sourceChildId = childId
        if (childId === staleContinuationId) return { status: 201, body: { state: 'ABORTED', node_id: 'N1', attempt: 1 } }
        return { status: 201, body: { node_id: 'N1', attempt: 1 } }
      },
      placement: childId => {
        if (childId === sourceChildId) return { status: 200, body: { state: 'COMPLETED', node_id: 'N1', attempt: 1 } }
        staleContinuationId ??= childId
        return childId === staleContinuationId ? { status: 200, body: { state: 'ABORTED', node_id: 'N1', attempt: 1 } } : undefined
      },
    })
    const first = await h.provider.start(startRequest())
    const firstStart = h.hostCalls.starts[0]!.body as StartChildRequest
    await expect(postCallback(h, { runId: firstStart.childId, ok: true, output: [], stopReason: 'completed', adapterSession: { id: '12345678-1234-4234-8234-123456789abc', resumable: true } }, firstStart.callbackUrl)).resolves.toBe(200)

    const continuation = await h.provider.continueAdapter(String(first.id), startRequest())
    expect(staleContinuationId).toBeDefined()
    expect(String(continuation.id)).not.toBe(staleContinuationId)
    expect(h.schedCalls.placements[1]?.body.task_id).not.toBe(staleContinuationId)
    expect(h.hostCalls.starts).toHaveLength(2)
    expect(h.schedCalls.cancellations).toHaveLength(0)
  })

  it('does not publish a run when the placement recovery fence was lost during host start', async () => {
    const cancel = vi.fn(async () => {})
    const placementRecovery: PlacementRecovery = {
      async begin() { return 'old-owner' },
      async recordPlacement() { return true },
      async finish() { return false },
      cancel,
    }
    const h = await setup({ placementRecovery })
    await expect(h.provider.start(startRequest())).rejects.toMatchObject({ code: 'REMOTE_PLACEMENT_FENCED' })
    expect(h.hostCalls.starts).toHaveLength(1)
    expect(cancel).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ attempt: 1, nodeId: 'N1' }), 'old-owner')
  })

  it('reclaims durable cleanup when cancellation arrives during recovery finish', async () => {
    const controller = new AbortController()
    const cancel = vi.fn(async (childId: string, _placement: unknown, ownerToken: string) => {
      if (active === ownerToken) active = undefined
      expect(childId).toEqual(expect.any(String))
    })
    let active: string | undefined
    let nextOwner = 0
    const placementRecovery: PlacementRecovery = {
      async begin() {
        if (active) return undefined
        active = `owner-${++nextOwner}`
        return active
      },
      async recordPlacement(_childId, ownerToken) { return active === ownerToken },
      async finish(_childId, ownerToken) {
        if (active !== ownerToken) return false
        active = undefined
        controller.abort()
        return true
      },
      cancel,
    }
    const h = await setup({ placementRecovery })
    await expect(h.provider.start({ ...startRequest(), signal: controller.signal })).rejects.toBeDefined()
    expect(nextOwner).toBe(2)
    expect(cancel).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ attempt: 1, nodeId: 'N1' }), 'owner-2')
  })

  it('happy path:place 201 → host start 200 → 回执结集;父描述真实采集;终态上报 scheduler', async () => {
    const h = await setup()
    const run = await h.provider.start(startRequest())

    // 放置:task_id = 父侧 mint 的 childId,realm 头在
    const placed = h.schedCalls.placements[0]!
    expect(placed.headers['x-lumo-realm']).toBe('dev')
    expect(placed.body).toEqual({ task_id: String(run.id), cluster_id: '', requires: [{ key: `project-workspace:test-project:test/project:${'a'.repeat(40)}` }], priority: 0 })

    // 承载 start:StartChildRequest 契约校验过,父描述是父侧本地真实采集
    const startCall = h.hostCalls.starts[0]!
    assertStartChildRequest(startCall.body)
    const req = startCall.body as StartChildRequest
    expect(startCall.headers['x-lumo-realm']).toBe('dev')
    expect(startCall.headers['x-lumo-seam-token']).toBe('t0k')
    expect(req.childId).toBe(String(run.id))
    expect(req.realm).toBe('dev')
    expect(req.label).toBe('child task')
    expect(req.parent).toEqual({
      sessionId: 'parent-sess',
      delegationDepth: 2,
      provider: 'mock',
      model: 'mock',
      maxTokens: 4096,
    })
    expect(req.prompt).toEqual([{ type: 'text', text: 'child 任务' }])
    expect(req.descriptor).toEqual({ version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'one-shot', provider: 'lumo-remote', label: 'child task' })
    // callbackUrl 带 per-run secret 能力段(评审 Important:回调面最小鉴权;
    // host 原样 POST,secret 不重写不剥离)
    const cb = new URL(req.callbackUrl)
    expect(cb.origin).toBe(`http://127.0.0.1:${(h.assembly.server.address() as AddressInfo).port}`)
    expect(cb.pathname.split('/').filter(Boolean)).toEqual([
      'subagent',
      'result',
      String(run.id),
      expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    ])

    // 远端 provider 仅返回执行句柄，不暴露本进程 Agent。
    expect(run).not.toHaveProperty('localAgent')

    // 回执(模拟承载侧 deliverCallback) → result 结集
    const status = await postCallback(h, {
      runId: String(run.id),
      ok: true,
      output: [{ type: 'text', text: 'child 答复' }],
      stopReason: 'completed',
    })
    expect(status).toBe(200)
    const result = await run.result
    expect(result).toEqual({ output: [{ type: 'text', text: 'child 答复' }], stopReason: 'completed' })

    // 终态上报(scheduler /v1/tasks/{childId}/result)best-effort 必达;
    // 带上放置时拿到的 attempt —— scheduler 的 resultRequest 用它给陈旧上报做栅栏。
    const report = await waitFor(() => h.schedCalls.results[0], 'scheduler 终态上报')
    expect(report.headers['x-lumo-realm']).toBe('dev')
    expect(report.body).toEqual({ state: 'COMPLETED', attempt: 1, node_id: 'N1' })
  })

  it('waits for a queued placement before starting the assigned host', async () => {
    let polls = 0
    const h = await setup({
      schedule: () => ({ status: 202, body: { state: 'PENDING' } }),
      poll: () => ++polls === 1 ? { state: 'PENDING' } : { state: 'PLACED', node_id: 'N1', attempt: 1 },
    })
    const run = await h.provider.start(startRequest())
    expect(polls).toBe(2)
    expect(h.hostCalls.starts).toHaveLength(1)
    expect(h.hostCalls.starts[0]?.body).toMatchObject({ schedulerAttempt: 1, schedulerNodeId: 'N1' })
    await postCallback(h, { runId: String(run.id), ok: true, stopReason: 'completed' })
    await run.result
  })

  it('cancels a queued task when the caller aborts before assignment', async () => {
    const h = await setup({ schedule: () => ({ status: 202, body: { state: 'PENDING' } }), poll: () => ({ state: 'PENDING' }) })
    const controller = new AbortController()
    const pending = h.provider.start({ ...startRequest(), signal: controller.signal })
    await waitFor(() => h.schedCalls.placements[0], 'queued placement')
    controller.abort(new Error('parent stopped'))
    await expect(pending).rejects.toThrow()
    expect(h.hostCalls.starts).toHaveLength(0)
    expect(h.schedCalls.cancellations).toHaveLength(1)
    expect(h.schedCalls.results).toHaveLength(0)
  })

  it('host rejection cancels the assigned attempt without falsely failing a possibly live child', async () => {
    const h = await setup({ nodeTokens: { N1: 'wrong' } })
    const error = await h.provider.start(startRequest()).then(() => undefined, (e: unknown) => e)
    expect(error).toBeInstanceOf(SeamError)
    expect((error as SeamError).code).toBe('forbidden')
    expect(h.schedCalls.placements).toHaveLength(1)
    expect(h.hostCalls.starts).toHaveLength(1)
    expect(h.schedCalls.cancellations).toHaveLength(1)
    expect(h.schedCalls.cancellations[0]?.body).toEqual({ attempt: 1, node_id: 'N1' })
    expect(h.schedCalls.results).toHaveLength(0)
  })

  it('dispose → host stop 收到;dispose 幂等(两次调用只一次 fetch);回调 aborted 结集', async () => {
    const h = await setup()
    const run = await h.provider.start(startRequest())
    await run.dispose()
    await run.dispose()
    expect(h.hostCalls.stops).toHaveLength(1)
    expect(h.hostCalls.stops[0]!.body).toEqual({ childId: String(run.id), attempt: 1, nodeId: 'N1' })

    const status = await postCallback(h, { runId: String(run.id), ok: true, output: [], stopReason: 'aborted' })
    expect(status).toBe(200)
    expect((await run.result).stopReason).toBe('aborted')
  })

  it('装配 job-control 时 dispose 投递 JobRef，不绕回承载 stop HTTP', async () => {
    const dispatched: unknown[] = []
    const control: JobControlSeam = {
      async dispatch(request) {
        dispatched.push(request)
        return { allowed: true, effect: 'requested' }
      },
      async events() { return [] },
      async snapshot() { return undefined },
    }
    const h = await setup({ jobControl: control })
    const run = await h.provider.start(startRequest())

    await run.dispose()

    expect(h.hostCalls.stops).toHaveLength(0)
    expect(dispatched).toEqual([expect.objectContaining({
      ref: { sessionRef: 'parent-sess', node: 'N1', jobId: String(run.id) },
      command: 'kill', actor: 'subagent-parent', role: 'operator', reason: 'parent disposed',
      correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    })])
  })

  it('伪造 secret:回执 → 404 且 run 不 resolve;注册条目不销毁,真回调照常结集', async () => {
    const h = await setup()
    const run = await h.provider.start(startRequest())
    const forged = new URL(callbackUrlOf(h))
    forged.pathname = forged.pathname.replace(/\/[^/]+$/, '') + '/wrong-secret'
    const status = await postCallback(h, { runId: String(run.id), ok: true, output: [], stopReason: 'completed' }, forged.toString())
    expect(status).toBe(404)
    expect(await settleVerdict(run.result)).toBe('pending')
    // 伪造请求被拒后条目必须仍在(错 secret 不摘表,否则攻击者可 DoS 挂起中的 run)
    const ok = await postCallback(h, { runId: String(run.id), ok: true, output: [{ type: 'text', text: '真回执' }], stopReason: 'completed' })
    expect(ok).toBe(200)
    expect(await run.result).toEqual({ output: [{ type: 'text', text: '真回执' }], stopReason: 'completed' })
  })

  it('plain /subagent/result/{runId} 无 secret 段 → 404,run 不 resolve', async () => {
    const h = await setup()
    const run = await h.provider.start(startRequest())
    const port = (h.assembly.server.address() as AddressInfo).port
    const status = await postCallback(h,
      { runId: String(run.id), ok: true, output: [], stopReason: 'completed' },
      `http://127.0.0.1:${port}/subagent/result/${String(run.id)}`)
    expect(status).toBe(404)
    expect(await settleVerdict(run.result)).toBe('pending')
  })

  it('回执体 runId 未注册 → 404,已注册 run 不被 resolve', async () => {
    const h = await setup()
    const run = await h.provider.start(startRequest())
    const port = (h.assembly.server.address() as AddressInfo).port
    const status = await postCallback(h,
      { runId: 'never-minted', ok: true, output: [], stopReason: 'completed' },
      `http://127.0.0.1:${port}/subagent/result/never-minted/fake-secret`)
    expect(status).toBe(404)
    expect(await settleVerdict(run.result)).toBe('pending')
  })

  it('回调端口被占:EADDRINUSE fail-fast,apply 拒绝(不再"活着却收不到回执")', async () => {
    // 占住端口后 apply 的 listen 必然失败:只 log 不抛的实现会把 node 装配成
    // "活着却收不回执"的状态 —— 所有委派永久挂起(评审 Minor ③ 钉死)。
    const occupier = createServer()
    await listen(occupier, 0)
    const busyPort = (occupier.address() as AddressInfo).port
    try {
      const ctx = new Context()
      // schedulerUrl/hostTokens 不参与:listen 失败先于任何出站调用,也先于 registerProvider
      await expect(registerSubagentRemote(ctx, {
        schedulerUrl: 'http://127.0.0.1:9',
        nodeUrls: { N1: 'http://127.0.0.1:9' },
        hostTokens: { N1: 't0k' },
        realm: 'dev',
        callbackPort: busyPort,
        callbackHost: '127.0.0.1',
      })).rejects.toThrow(/EADDRINUSE/)
    } finally {
      await closeServer(occupier)
    }
  })
})

async function recoveryFixture(limit = 1, options: SetupOptions = {}) {
  const { createTeamHandoff } = await import('../../agent-teams/src/handoff.ts')
  const { createTeam, addMember, addTasks } = await import('../../agent-teams/src/model.ts')
  const team = { ...addTasks(addMember(createTeam({ id: 'team', name: 'team', topology: 'pipeline', captainSessionId: 'parent-sess', now: Date.now() }), { name: 'worker', provider: 'lumo-remote' }, Date.now()), [{ subject: 'Finish', acceptance: 'Verified output' }], Date.now()).team, realm: 'dev', ownerUserId: 'owner' }
  team.tasks[0]!.attempt = 1
  const handoff = createTeamHandoff(team, 't1', team.members[0]!, Date.now())
  const scope = new SessionMeterRegistry({ issue: async () => ({ id: '12345678-1234-1234-1234-123456789abc' }), adopt: async () => { throw new Error('unused') }, assertActive: async () => {}, release: async () => {} })
  scope.bind('parent-sess', { context: { userId: 'owner', projectId: 'project', agentId: 'a', componentId: 'c', feature: 'f' }, traceId: 'trace' })
  let placements = 0
  const h = await setup({ meteringScope: scope, hungRetryLimit: limit, schedule: () => ({ status: 201, body: { node_id: ++placements === 1 ? 'N1' : 'N2', attempt: 1 } }), ...options })
  const request = { ...startRequest(), prompt: [{ type: 'text' as const, text: JSON.stringify(handoff) }] }
  const notices: HandoffNotice[] = []
  const ctx = request.parent.ctx as unknown as { on(name: string, listener: (value: HandoffNotice) => void): void }
  ctx.on(REMOTE_HANDOFF_EVENT, value => { notices.push(value) })
  return { h, request, notices }
}
it('retries a stopped tool-free handoff with history and hard node anti-affinity', async () => {
  const { h, request, notices } = await recoveryFixture()
  const run = await h.provider.start(request), first = h.hostCalls.starts[0]!.body as unknown as StartChildRequest
  const seed: readonly SessionEvent[] = []
  expect(await postCallback(h, { runId: first.childId, ok: false, code: 'AGENT_HUNG', message: 'stopped', recovery: { sourceSessionId: first.childId, nodeId: 'N1', seed } })).toBe(200)
  const successor = await waitFor(() => h.hostCalls.starts[1], 'seeded successor')
  expect(successor.body.recoverySeed).toEqual(seed); expect(successor.body.childId).not.toBe(first.childId)
  expect(h.schedCalls.placements[1]?.body.avoid_nodes).toEqual(['N1'])
  await postCallback(h, { runId: String(successor.body.childId), ok: true, output: [{ type: 'text', text: 'recovered' }], stopReason: 'completed' }, String(successor.body.callbackUrl))
  expect(await run.result).toMatchObject({ stopReason: 'completed', output: [{ type: 'text', text: 'recovered' }] })
  expect(notices.map(notice => notice.steps[0]?.phase)).toEqual(['placing', 'starting', 'running', 'completed'])
  expect(notices.at(-1)).toMatchObject({ childSessionId: String(run.id), steps: [
    { fromRun: first.childId, toRun: successor.body.childId, fromNode: 'N1', toNode: 'N2', checkpointEvents: 0, acceptedAt: expect.any(Number) },
  ] })
  expect(JSON.stringify(notices)).not.toMatch(/callbackUrl|ownerUserId|seed|prompt|recovered/)
})
it('retains each handoff and excludes every previously stopped node until the configured limit', async () => {
  let index = 0
  const { h, request, notices } = await recoveryFixture(2, { schedule: () => ({ status: 201, body: { node_id: `N${++index}`, attempt: 1 } }) })
  const run = await h.provider.start(request)
  for (let i = 0; i < 3; i++) {
    const child = await waitFor(() => h.hostCalls.starts[i]?.body, 'recovery admission')
    const runId = String(child.childId)
    await postCallback(h, { runId, ok: false, code: 'AGENT_HUNG', recovery: { sourceSessionId: runId, nodeId: `N${i + 1}`, seed: [] } }, String(child.callbackUrl))
  }
  await expect(run.result).rejects.toMatchObject({ code: 'AGENT_HUNG' })
  expect(h.schedCalls.placements).toHaveLength(3)
  expect(h.schedCalls.placements[2]?.body.avoid_nodes).toEqual(['N1', 'N2'])
  expect(notices.at(-1)).toMatchObject({ childSessionId: String(run.id), steps: [
    { phase: 'hung', fromNode: 'N1', toNode: 'N2', toRun: h.hostCalls.starts[1]?.body.childId },
    { phase: 'limit', fromNode: 'N2', toNode: 'N3', fromRun: h.hostCalls.starts[1]?.body.childId },
  ] })
  await run.dispose()
  expect(h.hostCalls.stops).toEqual([])
})

it('cancels an assignment that violates anti-affinity before starting the successor', async () => {
  const { h, request, notices } = await recoveryFixture(1, { schedule: () => ({ status: 201, body: { node_id: 'N1', attempt: 1 } }) })
  const run = await h.provider.start(request)
  const runId = String(run.id)
  await postCallback(h, { runId, ok: false, code: 'AGENT_HUNG', recovery: { sourceSessionId: runId, nodeId: 'N1', seed: [] } })
  await expect(run.result).rejects.toMatchObject({ code: 'REMOTE_RECOVERY_NODE_REUSED' })
  expect(h.hostCalls.starts).toHaveLength(1)
  expect(h.schedCalls.cancellations[0]?.body).toEqual({ attempt: 1, node_id: 'N1' })
  expect(notices.at(-1)?.steps[0]?.phase).toBe('setup_failed')
})

it('stops the bounded recovery chain and routes dispose to the successor', async () => {
  const { h, request, notices } = await recoveryFixture()
  const run = await h.provider.start(request), first = h.hostCalls.starts[0]!.body as unknown as StartChildRequest
  await postCallback(h, { runId: first.childId, ok: false, code: 'AGENT_HUNG', recovery: { sourceSessionId: first.childId, nodeId: 'N1', seed: [] } })
  const successor = await waitFor(() => h.hostCalls.starts[1], 'seeded successor')
  // Receiving the request on the test host does not mean the provider has
  // received the acknowledgement. Only this event transfers ownership.
  await waitFor(() => notices.find(n => n.steps[0]?.phase === 'running'), 'accepted successor')
  await Promise.all([run.dispose(), run.dispose()])
  expect(h.hostCalls.stops).toHaveLength(1)
  expect(h.hostCalls.stops[0]?.body.childId).toBe(successor.body.childId)
  expect(notices.at(-1)?.steps[0]?.phase).toBe('stop_pending')
  await postCallback(h, { runId: String(successor.body.childId), ok: false, code: 'AGENT_HUNG', recovery: { sourceSessionId: String(successor.body.childId), nodeId: 'N2', seed: [] } }, String(successor.body.callbackUrl))
  await expect(run.result).rejects.toThrow(); expect(h.hostCalls.starts).toHaveLength(2)
})

function barrier() {
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  return { release, wait }
}

async function blockedTransfer(options: SetupOptions) {
  const ack = barrier()
  const { h, request, notices } = await recoveryFixture(2, { ...options, beforeStartAck: async child => {
    if (child.recoverySeed) await ack.wait
  } })
  const run = await h.provider.start(request)
  const first = String(run.id)
  await postCallback(h, { runId: first, ok: false, code: 'AGENT_HUNG', recovery: { sourceSessionId: first, nodeId: 'N1', seed: [] } })
  const next = await waitFor(() => h.hostCalls.starts[1]?.body, 'unacknowledged successor')
  return { h, run, notices, next, ack }
}

it('joins cancellation during a stalled successor start; late acknowledgement cannot resurrect it', async () => {
  const cancelled: string[] = []
  const barrierAck = barrier()
  const { h, run, notices, next, ack } = await blockedTransfer({ beforeCancelAck: async id => {
    cancelled.push(id)
    await barrierAck.wait
    return 202
  } })
  try {
    let stopped = false
    const dispose = Promise.all([run.dispose(), run.dispose()]).then(() => { stopped = true })
    await waitFor(() => cancelled[0], 'successor cancellation')
    expect(stopped).toBe(false)
    expect(notices.at(-1)?.steps[0]?.phase).toBe('stopping')
    expect(cancelled).toEqual([next.childId])
    expect(h.schedCalls.cancellations[0]?.body).toEqual({ attempt: 1, node_id: 'N2' })
    expect(h.hostCalls.stops).toEqual([])
    barrierAck.release()
    await dispose
    expect(notices.at(-1)?.steps[0]?.phase).toBe('stop_pending')
    await expect(run.result).rejects.toBeDefined()
    ack.release()
    await expect(postCallback(h, { runId: String(next.childId), ok: true, stopReason: 'completed' }, String(next.callbackUrl))).resolves.toBe(404)
    expect(h.hostCalls.starts).toHaveLength(2)
  } finally { ack.release(); barrierAck.release() }
})

it('reports unknown cancellation and retries only the unconfirmed successor assignment', async () => {
  const cancelled: string[] = []
  const { h, run, notices, next, ack } = await blockedTransfer({ beforeCancelAck: async id => {
    cancelled.push(id)
    return cancelled.length === 1 ? 503 : 200
  } })
  try {
    await expect(run.dispose()).rejects.toMatchObject({ code: 'REMOTE_CANCEL_UNKNOWN' })
    expect(notices.at(-1)?.steps[0]?.phase).toBe('stop_unknown')
    await run.dispose()
    expect(cancelled).toEqual([next.childId, next.childId])
    expect(h.schedCalls.cancellations.map(c => c.body)).toEqual(Array(2).fill({ attempt: 1, node_id: 'N2' }))
    expect(h.hostCalls.stops).toEqual([])
    await expect(run.result).rejects.toBeDefined()
  } finally { ack.release() }
})

it('drains recovery admissions including the cancellation journal before shutdown returns', async () => {
  const cancel = barrier()
  const recovery = memoryPlacementRecovery()
  recovery.cancel = vi.fn(async () => { await cancel.wait })
  const { h, run, next, ack } = await blockedTransfer({ placementRecovery: recovery })
  try {
    let closed = false
    const closing = h.provider.close().then(() => { closed = true })
    await waitFor(() => vi.mocked(recovery.cancel).mock.calls[0], 'durable cancellation')
    expect(closed).toBe(false)
    expect(recovery.cancel).toHaveBeenCalledWith(next.childId, { attempt: 1, nodeId: 'N2' }, expect.any(String))
    cancel.release()
    await closing
    await expect(run.result).rejects.toMatchObject({ code: 'REMOTE_PROVIDER_CLOSED' })
  } finally { ack.release(); cancel.release() }
})

it('rejects a checkpoint from a node outside the confirmed assignment', async () => {
  const { h, request } = await recoveryFixture()
  const run = await h.provider.start(request)
  const runId = String(run.id)
  await postCallback(h, { runId, ok: false, code: 'AGENT_HUNG', recovery: { sourceSessionId: runId, nodeId: 'N2', seed: [] } })
  await expect(run.result).rejects.toMatchObject({ code: 'REMOTE_CHECKPOINT_MISMATCH' })
  expect(h.schedCalls.placements).toHaveLength(1)
})
