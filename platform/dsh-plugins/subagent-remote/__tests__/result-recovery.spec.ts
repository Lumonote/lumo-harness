import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it, vi } from 'vitest'
import { RemoteSubagentProvider } from '../src/provider.ts'
import type { CallbackRegistration } from '../../../shared/subagent-receipts.ts'
import type { PendingEntry } from '../src/callback.ts'

const providers: RemoteSubagentProvider[] = []
afterEach(async () => { for (const provider of providers.splice(0)) await provider.close(); vi.useRealTimers(); vi.unstubAllGlobals() })
const parent = { session: { header: { id: 'parent' } } } as Agent
function setup() {
  let receipt: CallbackRegistration = { secretHash: 'secret', attempt: 1, nodeId: 'node', parentSessionId: 'parent', ownerUserId: 'owner' }
  let placement = { task_id: 'child', realm: 'realm', attempt: 1, node_id: 'node', state: 'RUNNING' }
  let offline = false, reportRejected = false, reportCurrent = false
  const fetch = vi.fn(async (url: string | URL | Request) => {
    if (offline) throw new Error('network unavailable')
    if (String(url).endsWith('/result')) return reportCurrent ? Response.json(placement) : new Response(null, { status: reportRejected ? 409 : 204 })
    return Response.json(placement)
  })
  vi.stubGlobal('fetch', fetch)
  const pending = new Map<string, PendingEntry>(), put = vi.fn()
  const provider = new RemoteSubagentProvider({ realm: 'realm', ownerUserId: 'owner', schedulerUrl: 'http://scheduler.invalid',
    callbackPort: 8092, nodeUrls: {}, hostTokens: {}, reconciliationIntervalMs: 100 }, pending, 'test', {
    get: async () => receipt, register: async () => {}, put,
  })
  providers.push(provider)
  return { provider, pending, put, fetch, receipt: (patch: Partial<CallbackRegistration>) => { receipt = { ...receipt, ...patch } },
    placement: (patch: Partial<typeof placement>) => { placement = { ...placement, ...patch } },
    offline: (value: boolean) => { offline = value }, rejectReport: () => { reportRejected = true }, reportCurrent: () => { reportCurrent = true } }
}

it.each(['FAILED', 'LOST', 'ABORTED'])('settles a recovered permanent node loss from Scheduler %s', async state => {
  const h = setup(); h.placement({ state })
  const run = await h.provider.recover('child', parent)
  if (state === 'ABORTED') await expect(run.result).resolves.toMatchObject({ stopReason: 'aborted' })
  else await expect(run.result).rejects.toMatchObject({ code: 'REMOTE_EXECUTION_LOST' })
  expect(h.pending.size).toBe(0)
  // Derived infrastructure failure must not overwrite a late immutable host receipt.
  expect(h.put).not.toHaveBeenCalled()
})

it('keeps disconnected runs pending, then reconciles automatically after connectivity returns', async () => {
  vi.useFakeTimers()
  const h = setup(); h.offline(true)
  const run = await h.provider.recover('child', parent)
  const settled = vi.fn(); void run.result.then(settled, settled)
  await vi.advanceTimersByTimeAsync(200)
  expect(settled).not.toHaveBeenCalled(); expect(h.pending.size).toBe(1)
  h.offline(false); h.placement({ state: 'FAILED' })
  await vi.advanceTimersByTimeAsync(100)
  await expect(run.result).rejects.toMatchObject({ code: 'REMOTE_EXECUTION_LOST' })
  await vi.advanceTimersByTimeAsync(100)
  expect(settled).toHaveBeenCalledTimes(1); expect(h.pending.size).toBe(0)
})

it('returns the durable child output when its callback transport was lost', async () => {
  const h = setup(), run = await h.provider.recover('child', parent)
  h.receipt({ body: { runId: 'child', ok: true, output: [{ type: 'text', text: 'durable output' }], stopReason: 'completed' } })
  await h.provider.reconcile()
  await expect(run.result).resolves.toMatchObject({ output: [{ type: 'text', text: 'durable output' }], stopReason: 'completed' })
  expect(h.pending.size).toBe(0)
})

it('does not revive an old attempt from a late success receipt', async () => {
  const h = setup(), run = await h.provider.recover('child', parent)
  h.receipt({ body: { runId: 'child', ok: true, output: [], stopReason: 'completed' } })
  h.rejectReport(); h.placement({ attempt: 2, node_id: 'replacement' })
  await h.provider.reconcile()
  await expect(run.result).rejects.toMatchObject({ code: 'REMOTE_RUN_SUPERSEDED' })
  expect(h.pending.size).toBe(0)
})

it.each([
  [{ attempt: 2, node_id: 'replacement' }, 'REMOTE_RUN_SUPERSEDED'],
  [{ state: 'FAILED' }, 'REMOTE_EXECUTION_LOST'],
] as const)('rejects a late receipt when Scheduler returns HTTP 200 with a conflicting assignment %j', async (placement, code) => {
  const h = setup(), run = await h.provider.recover('child', parent)
  h.receipt({ body: { runId: 'child', ok: true, output: [], stopReason: 'completed' } })
  h.reportCurrent(); h.placement(placement)
  await h.provider.reconcile()
  await expect(run.result).rejects.toMatchObject({ code })
  expect(h.pending.size).toBe(0)
})

it('does not infer failure from an unrelated or incomplete placement identity', async () => {
  const h = setup(), run = await h.provider.recover('child', parent), settled = vi.fn()
  void run.result.then(settled, settled)
  for (const patch of [{ realm: 'other', state: 'FAILED' }, { realm: 'realm', task_id: 'other' }, { task_id: 'child', node_id: 'other' }, { node_id: 'node', attempt: 0 }]) {
    h.placement(patch); await h.provider.reconcile()
    expect(settled).not.toHaveBeenCalled()
  }
  expect(h.pending.size).toBe(1)
})

it('settles a failed placement after dispose, even when the execution host never returns', async () => {
  const h = setup(), run = await h.provider.recover('child', parent)
  h.placement({ state: 'FAILED' })
  await run.dispose(); await run.dispose()
  await expect(run.result).rejects.toMatchObject({ code: 'REMOTE_EXECUTION_LOST' })
  expect(h.fetch.mock.calls.filter(([url]) => String(url).endsWith('/cancel'))).toHaveLength(1)
  expect(h.pending.size).toBe(0)
})

it('also reconciles newly started runs without requiring parent restart', async () => {
  vi.useFakeTimers()
  const pending = new Map<string, PendingEntry>()
  let state = 'RUNNING', childId = ''
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('/v1/placements')) {
      childId = JSON.parse(String(init?.body)).task_id
      return Response.json({ task_id: childId, realm: 'realm', attempt: 1, node_id: 'node', state: 'PLACED' }, { status: 201 })
    }
    if (String(url).endsWith('/subagent/start')) return Response.json({ ok: true })
    return Response.json({ task_id: childId, realm: 'realm', attempt: 1, node_id: 'node', state })
  }))
  const provider = new RemoteSubagentProvider({ schedulerUrl: 'http://scheduler.invalid', realm: 'realm', callbackPort: 8092,
    nodeUrls: { node: 'http://node.invalid' }, hostTokens: { node: 'token' }, reconciliationIntervalMs: 100 }, pending)
  providers.push(provider)
  const ctx = new Context()
  try {
    const run = await provider.start({ cwd: '/tmp', prompt: [{ type: 'text', text: 'text task' }], signal: new AbortController().signal,
      parent: { id: SessionId('parent'), options: {}, ctx, session: { header: { id: SessionId('parent') }, events: [] } } as unknown as Agent })
    state = 'FAILED'
    await vi.advanceTimersByTimeAsync(100)
    await expect(run.result).rejects.toMatchObject({ code: 'REMOTE_EXECUTION_LOST' })
    expect(pending.size).toBe(0)
  } finally { await ctx.fiber.dispose() }
})

it('rejects recovery after shutdown instead of attaching an unwatched result', async () => {
  const h = setup()
  await h.provider.close()
  await expect(h.provider.recover('child', parent)).rejects.toMatchObject({ code: 'REMOTE_PROVIDER_CLOSED' })
  expect(h.pending.size).toBe(0)
})

it('waits for an overlapping admission to cancel its placement before shutdown completes', async () => {
  let allocated!: () => void, release!: () => void
  const allocation = new Promise<void>(resolve => { allocated = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const pending = new Map<string, PendingEntry>()
  let childId = ''
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('/v1/placements')) {
      childId = JSON.parse(String(init?.body)).task_id
      allocated(); await gate
      return Response.json({ task_id: childId, realm: 'realm', attempt: 1, node_id: 'node', state: 'PLACED' }, { status: 201 })
    }
    if (String(url).endsWith('/subagent/start')) {
      init?.signal?.throwIfAborted()
      return Response.json({ ok: true })
    }
    return Response.json({ task_id: childId, realm: 'realm', attempt: 1, node_id: 'node', state: 'ABORTED' })
  })
  vi.stubGlobal('fetch', fetch)
  const provider = new RemoteSubagentProvider({ schedulerUrl: 'http://scheduler.invalid', realm: 'realm', callbackPort: 8092,
    nodeUrls: { node: 'http://node.invalid' }, hostTokens: { node: 'token' } }, pending)
  providers.push(provider)
  const ctx = new Context()
  try {
    const admission = provider.start({ cwd: '/tmp', prompt: [{ type: 'text', text: 'text task' }], signal: new AbortController().signal,
      parent: { id: SessionId('parent'), options: {}, ctx, session: { header: { id: SessionId('parent') }, events: [] } } as unknown as Agent })
    const result = admission.then(() => 'started', () => 'cancelled')
    await allocation
    const closed = vi.fn(), closing = provider.close().then(closed), closingAgain = provider.close().then(closed)
    await Promise.resolve(); await Promise.resolve()
    expect(closed).not.toHaveBeenCalled()
    release()
    expect(await result).toBe('cancelled')
    await Promise.all([closing, closingAgain])
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/cancel'))).toBe(true)
    expect(pending.size).toBe(0)
  } finally { release(); await ctx.fiber.dispose() }
})
