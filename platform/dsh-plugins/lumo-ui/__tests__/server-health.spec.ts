import { describe, expect, it, vi } from 'vitest'
import { serverHealth, validServerHealth } from '../src/server-health.ts'
const config = { deploymentMode: 'cluster' as const, clusterStatus: 'ready', schedulerUrl: 'http://scheduler', projectsUrl: 'http://projects', registryUrl: 'http://registry' }
const identity = { version: '1.2.3', dshSha: 'a'.repeat(40) }
describe('server identity and readiness', () => {
  it('requires runtime services and live cluster dependencies', async () => {
    const fetcher = vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
    const healthy = await serverHealth(config, () => ({}), fetcher, identity)
    expect(validServerHealth(healthy, identity)).toBe(true)
    expect(validServerHealth(healthy, { ...identity, version: 'other' })).toBe(false)
    const missing = await serverHealth(config, name => name === 'sessions' ? undefined : {}, fetcher, identity)
    expect(missing).toMatchObject({ ready: false, executionReady: false, dependencies: { sessions: false } })
  })
  it('does not turn a reachable 404 or a login redirect into health', async () => {
    for (const status of [404, 401, 302, 500]) {
      const health = await serverHealth(config, () => ({}), async () => new Response(null, { status }), identity)
      expect(health.ready).toBe(false)
    }
  })
  it('does not require server middleware for a local runtime', async () => {
    const fetcher = vi.fn()
    const health = await serverHealth({ ...config, deploymentMode: 'local', clusterStatus: 'not_ready' }, () => ({}), fetcher, identity)
    expect(validServerHealth(health, identity)).toBe(true)
    expect(fetcher).not.toHaveBeenCalled()
  })
})
