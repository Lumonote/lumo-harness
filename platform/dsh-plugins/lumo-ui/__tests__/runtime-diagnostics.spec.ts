import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { api, type Config } from '../src/index.ts'
import { diagnosticsReport } from '../src/runtime-diagnostics-report.ts'

const settings: Config = {
  schedulerUrl: 'http://scheduler.test', projectsUrl: 'http://projects.test', flowsUrl: '', connectorUrl: 'http://connector.test',
  governanceUrl: 'http://governance.test', registryUrl: '', realm: 'private-realm', userId: 'private-actor', roles: ['platform_admin'],
  projectId: '', deptId: '', controlPlaneToken: 'private-secret', identityAssertionSecret: '', timeoutMs: 5000,
  deploymentMode: 'cluster', storageBackend: 'postgres', middleware: [], clusterStatus: 'not_ready', plugins: [], sessionControlUrl: '',
  desktopHandoffFile: '', skillhubCatalogFile: '', skillhubInstallFile: '', skillhubRoot: '', skillhubCommand: '', skillhubApiBase: '', skillhubSnapshotFile: '',
}
async function invoke(overrides: Partial<Config> = {}, method = 'GET', probeBucket?: (signal: AbortSignal) => Promise<boolean>) {
  const req = Object.assign(Readable.from([]), { method, url: '/lumo/api/ops/diagnostics?realm=forged',
    headers: { 'x-lumo-realm': 'forged', 'x-lumo-roles': 'platform_admin' } })
  const result = { status: 0, text: '' }
  const res = { writeHead(code: number, headers: Record<string, string>) {
    expect(headers['cache-control']).toBe('no-store')
    result.status = code
  }, end(chunk: string) { result.text = chunk } }
  const store = probeBucket ? { probeBucket, putContent: vi.fn(), get: vi.fn() } : undefined
  await api({ ...settings, ...overrides }, undefined, undefined, undefined, undefined, req as never, res as never, undefined, undefined, store)
  return result
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

it('authenticates before probing and rejects forged roles, local requests and mutations', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  for (const roles of [['admin'], ['realm_admin'], ['viewer']]) expect((await invoke({ roles })).status).toBe(403)
  expect((await invoke({ identityAssertionSecret: 'a'.repeat(40) })).status).toBe(401)
  expect((await invoke({ deploymentMode: 'local' })).status).toBe(501)
  expect((await invoke({}, 'POST')).status).toBe(405)
  expect(fetch).not.toHaveBeenCalled()
})

it('keeps partial results during a cluster outage and never returns raw tenant or service content', async () => {
  vi.stubEnv('LUMO_SERVER_VERSION', '1.2.3-private-key')
  vi.stubEnv('LUMO_SERVER_DSH_SHA', 'private-sha')
  const probe = vi.fn(async () => { throw Error('private-bucket') })
  const fetch = vi.fn(async (path: string) => {
    if (path.endsWith('/v1/projects')) return Response.json({ projects: [{ id: 'private-project' }] })
    if (path.endsWith('/v1/workers')) return Response.json({ workers: [
      { worker_kind: 'agent', display_name: 'private-name', runtime_status: 'active', status: 'active', active_tasks: 3 },
      { worker_kind: 'human', active_tasks: 40 },
    ] })
    if (path.endsWith('/v1/delegations')) return Response.json({ tasks: [
      { state: 'FAILED', title: 'private-title', last_error: 'private-log', updated_at: '2026-11-03T07:01:00Z' },
      { state: 'RUNNING', assignee_worker_id: 'human:private-actor' },
      { state: 'QUEUED', assignee_worker_id: 'agent:private-agent' }, { state: 'BLOCKED' },
    ] })
    if (path.includes('connector')) throw Error('private-address')
    return Response.json({ host: 'private-host' })
  })
  vi.stubGlobal('fetch', fetch)
  const response = await invoke({}, 'GET', probe)
  expect(response.status).toBe(200)
  expect(probe).toHaveBeenCalledOnce()
  expect(probe).toHaveBeenCalledWith(expect.any(AbortSignal))
  expect(response.text).not.toMatch(/private-|\.test|forged/)
  const report = diagnosticsReport(JSON.parse(response.text))
  expect(report).toMatchObject({
    platformVersion: null, reportedSha: null, clusterReady: false, database: 'ok', objectStore: 'failed',
    services: { connector: 'failed', projects: 'ok', registry: 'disabled' },
    agents: { state: 'ok', total: 1, online: 1, activeTasks: 3 },
    tasks: { state: 'ok', sampled: 4, running: 1, queued: 1, agentsRunning: 0, agentsQueued: 1, failed: 1, blocked: 1, lastFailureAt: '2026-11-03T07:01:00.000Z' },
  })
  expect(report.process.rssBytes).toBeGreaterThan(0)
  expect(report.tasks.recentIssues).toEqual([{ state: 'FAILED', updatedAt: '2026-11-03T07:01:00.000Z', agent: false }])
  for (const [path, init] of fetch.mock.calls as unknown as [string, RequestInit][]) {
    expect(path).not.toContain('forged')
    expect(init).toMatchObject({ method: 'GET', headers: { 'X-Lumo-Realm': 'private-realm', 'X-Lumo-User': 'private-actor' } })
  }
})

it('distinguishes malformed data, denied reads and absent services from empty queues', async () => {
  const fetch = vi.fn(async (path: string) => path.endsWith('/v1/workers') ? new Response('private-error', { status: 403 }) : Response.json({}))
  vi.stubGlobal('fetch', fetch)
  const response = await invoke()
  expect(JSON.parse(response.text)).toMatchObject({
    database: 'unknown', objectStore: 'disabled', tasks: { state: 'unknown', queued: null }, agents: { state: 'forbidden', total: null },
  })
  fetch.mockClear()
  const single = await invoke({ deploymentMode: 'standalone' }, 'GET', async () => true)
  expect(JSON.parse(single.text)).toMatchObject({ objectStore: 'ok', tasks: { state: 'disabled' }, agents: { state: 'disabled' } })
  expect(fetch.mock.calls.some(([path]) => path.endsWith('/v1/workers') || path.endsWith('/v1/delegations'))).toBe(false)
})
