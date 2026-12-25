import { afterEach, expect, it, vi } from 'vitest'
import { startAgentWatchdog } from '../src/agent-watchdog.ts'
afterEach(() => { vi.useRealTimers() })
it('reports only stalled running agents, exempts suspend and backs off repeated failures', async () => {
  vi.useFakeTimers(); vi.setSystemTime(10000)
  const fetcher = vi.fn(async (url: string) => url.endsWith('/health') ? Response.json({ suspended: false, sessions: [
    { sessionId: 'hung', state: 'running', lastActivity: 0 },
    { sessionId: 'idle', state: 'idle', lastActivity: 0 },
    { sessionId: 'recent', state: 'running', lastActivity: 9900 },
    { sessionId: 'sleep', state: 'suspended', lastActivity: 0 },
  ] }) : new Response(null, { status: 200 }))
  const watch = startAgentWatchdog({ baseUrl: 'http://localhost', token: 'secret', timeoutMs: 1000, intervalMs: 100 }, fetcher as typeof fetch)
  await watch.tick(); expect(fetcher.mock.calls.filter(([url]) => url.includes('/hung'))).toEqual([['http://localhost/hung?session=hung', expect.anything()]])
  await watch.tick(); expect(fetcher.mock.calls.filter(([url]) => url.includes('/hung'))).toHaveLength(1)
  await watch.power('suspend'); const count = fetcher.mock.calls.length; await watch.tick(); expect(fetcher).toHaveBeenCalledTimes(count)
  await watch.power('resume'); await watch.tick(); expect(fetcher.mock.calls.at(-1)?.[0]).toBe('http://localhost/health')
  watch.close()
})
it('kills an unresponsive child only after the configured timeout', async () => {
  vi.useFakeTimers(); vi.setSystemTime(10000)
  const kill = vi.fn(), fetcher = vi.fn().mockRejectedValue(new Error('unreachable'))
  const watch = startAgentWatchdog({ baseUrl: 'http://localhost', token: 'secret', timeoutMs: 1000, intervalMs: 100, killHungProcess: kill, logger: { warn: vi.fn() } }, fetcher)
  await watch.tick(); vi.setSystemTime(10999); await watch.tick(); expect(kill).not.toHaveBeenCalled()
  vi.setSystemTime(11000); await watch.tick(); expect(kill).toHaveBeenCalledTimes(1)
  watch.close()
})

it('escalates only hung agents that failed to settle after cancellation', async () => {
  vi.useFakeTimers(); vi.setSystemTime(10000)
  const kill = vi.fn(); let quiescent = true
  const fetcher = vi.fn(async (url: string) => url.endsWith('/health') ? Response.json({ suspended: false, sessions: [{ sessionId: 's', state: 'hung', quiescent, lastActivity: 0 }] }) : new Response(null, { status: 200 }))
  const watch = startAgentWatchdog({ baseUrl: 'http://localhost', token: 'secret', timeoutMs: 1000, intervalMs: 100, killHungProcess: kill, logger: { warn: vi.fn() } }, fetcher as typeof fetch)
  await watch.tick(); vi.setSystemTime(11000); await watch.tick(); expect(kill).not.toHaveBeenCalled()
  quiescent = false; await watch.tick(); expect(kill).toHaveBeenCalledTimes(1); await watch.tick(); expect(kill).toHaveBeenCalledTimes(1)
  watch.close()
})
