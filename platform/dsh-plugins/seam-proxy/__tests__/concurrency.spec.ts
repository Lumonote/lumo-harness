import { afterEach, expect, it, vi } from 'vitest'
import { setImmediate } from 'node:timers/promises'
import { Balancer } from '../src/balancer.ts'
import { SeamProxyClient } from '../src/client.ts'
import { apply } from '../src/index.ts'
import { watchSeamEndpoints } from '../src/discovery.ts'

const ok = () => Response.json({ ok: true, value: [] })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

it('keeps active budgets across 24 parallel turns and restores the caller after a nested failure', async () => {
  const fetcher = vi.fn(async () => ok())
  vi.stubGlobal('fetch', fetcher)
  const onBudgetViolation = vi.fn()
  const client = new SeamProxyClient({ endpoints: ['http://cap'], realm: 'r', budgetMode: 'enforce', onBudgetViolation })
  const query = () => client.call('knowledge', 'query', [])
  await Promise.all(Array.from({ length: 24 }, (_, index) => client.runWithTurn(`turn-${index}`, async () => {
    for (let i = 0; i < 8; i++) await query()
    await expect(client.runWithTurn('nested', async () => { throw new Error('tool error') })).rejects.toThrow('tool error')
    await expect(query()).rejects.toMatchObject({ code: 'forbidden' })
  })))
  expect(fetcher).toHaveBeenCalledTimes(192)
  expect(new Set(onBudgetViolation.mock.calls.map(([v]) => v.turn)).size).toBe(24)
})

it('shares budgets between separate dispatches in one native session turn, including seq zero', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ok()))
  const services = new Map()
  const hooks = new Map()
  const ctx = { agents: { turnBoundaryOf: (session: object) => session }, logger: { info() {}, warn() {} },
    provide: (key: string, value: unknown) => services.set(key, value), effect: (fn: () => void) => fn(),
    on: (key: string, fn: unknown) => hooks.set(key, fn) }
  apply(ctx as never, { mode: 'remote', endpoints: ['http://cap'], realm: 'r', budgetMode: 'enforce' })
  const sessions = Array.from({ length: 24 }, (_, i) => ({ id: String(i), openTurnStartSeq: 0, lastTurn: 1 }))
  const execute = (session: object, signal = new AbortController().signal) => hooks.get('tools/execute')({ agent: { session }, signal },
    () => services.get('knowledge').query({}))
  for (let i = 0; i < 8; i++) await Promise.all(sessions.map(s => execute(s)))
  await expect(execute(sessions[0]!)).rejects.toMatchObject({ code: 'forbidden' })
  sessions[0]!.lastTurn++
  await expect(execute(sessions[0]!)).resolves.toEqual([])
  await expect(execute(sessions[0]!, AbortSignal.abort(new Error('caller left')))).rejects.toThrow('caller left')
})

it('excludes failed URLs after round-robin interleaving and never retries unlisted methods', async () => {
  const client = new SeamProxyClient({ endpoints: ['http://A:80/', 'http://a', 'http://b'], realm: 'r', maxAttempts: 6 })
  const fetcher = vi.fn(async (_url: string) => { throw new Error('unavailable') })
  vi.stubGlobal('fetch', fetcher)
  const pending = client.call('knowledge', 'query', [])
  await setImmediate()
  await expect(client.call('knowledge', 'unlisted', [])).rejects.toMatchObject({ code: 'unavailable' })
  await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
  expect(fetcher.mock.calls.map(([url]) => new URL(url).hostname)).toEqual(['a', 'b', 'b'])
})

it('interrupts backoff with the scope reason and preserves an untried endpoint', async () => {
  const abort = new AbortController()
  const client = new SeamProxyClient({ endpoints: ['http://a', 'http://b'], realm: 'r' })
  const fetcher = vi.fn().mockRejectedValueOnce(new Error('offline')).mockImplementation(async () => ok())
  vi.stubGlobal('fetch', fetcher)
  const pending = client.runWithTurn('a', () => client.call('knowledge', 'query', [], new AbortController().signal), abort.signal)
  await setImmediate()
  expect(client.health()[0]!.failures).toBe(1)
  abort.abort(new Error('cancelled turn'))
  await expect(pending).rejects.toThrow('cancelled turn')
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(client.health()[1]!.failures).toBe(0)
  await expect(client.call('knowledge', 'query', [])).resolves.toEqual([])
})

it('drops stale completions before, during and after a half-open probe or removal', () => {
  let now = 0
  const pool = new Balancer({ endpoints: ['http://a'], failureThreshold: 1, openForMs: 100, now: () => now })
  const lateSuccess = pool.acquire()!, lateFailure = pool.acquire()!
  pool.acquire()!.fail()
  now += 101
  const probe = pool.acquire()!
  lateSuccess.succeed()
  expect(pool.acquire()).toBeNull()
  probe.succeed(); lateFailure.fail(); probe.fail()
  expect(pool.health()[0]?.state).toBe('closed')
  const removed = pool.acquire()!
  pool.setEndpoints([])
  expect(pool.acquire()).toBeNull()
  pool.setEndpoints(['http://a'])
  removed.fail()
  expect(pool.health()[0]?.state).toBe('closed')
})

it('filters discovery by realm and cluster, preserves the last good list on error and withdraws on an empty snapshot', async () => {
  vi.useFakeTimers()
  const host = { ip: '::1', port: 8090, healthy: true, metadata: { realm: 'r', cluster_id: 'c' } }
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ hosts: [host, host, { ...host, enabled: false, port: 1 },
    { ...host, healthy: false, port: 2 }, { ...host, metadata: { realm: 'r', cluster_id: 'other' }, port: 3 },
    { ...host, metadata: { realm: 'other', cluster_id: 'c' }, port: 4 }] }))
    .mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(Response.json({ hosts: [] }))
  vi.stubGlobal('fetch', fetcher)
  const update = vi.fn(), warn = vi.fn()
  const stop = watchSeamEndpoints({ baseUrl: 'http://registry', serviceName: 'seams', groupName: 'g', clusterId: 'c' }, 'r', 'https:', update, warn)
  await vi.advanceTimersByTimeAsync(5_001)
  expect(update.mock.calls).toEqual([[['https://[::1]:8090']]])
  expect(warn).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(update).toHaveBeenLastCalledWith([])
  stop()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(fetcher).toHaveBeenCalledTimes(3)
})
