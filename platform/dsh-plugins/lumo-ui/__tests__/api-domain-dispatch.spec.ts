import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, type Config } from '../src/index.ts'

const config: Config = {
  deploymentMode: 'standalone', clusterStatus: 'offline', realm: 'workspace', userId: 'reader',
  roles: ['viewer'], storageBackend: 'postgres', projectId: '', deptId: '', middleware: [], plugins: [],
  schedulerUrl: '', projectsUrl: '', flowsUrl: '', connectorUrl: '', governanceUrl: '', registryUrl: '',
  controlPlaneToken: '', identityAssertionSecret: '', timeoutMs: 5000, sessionControlUrl: '', desktopHandoffFile: '',
  skillhubCatalogFile: '', skillhubInstallFile: '', skillhubRoot: '', skillhubCommand: '', skillhubApiBase: '', skillhubSnapshotFile: '',
}

describe('authenticated workbench route dispatch', () => {
  afterEach(() => vi.unstubAllGlobals())

  // An error is still a handled request. Falling through after a denial would
  // attempt a second write or allow a different handler to consume the body.
  it.each([
    ['POST', '/knowledge/query', 501],
    ['GET', '/skills/demos/upstream?skill=invalid', 400],
    ['GET', '/users/alice/security', 403],
    ['POST', '/delegations/invalid%2Ftask/cancel', 400],
    ['POST', '/projects/directory', 405],
    ['GET', '/knowledge/vault/status', 501],
    ['GET', '/unknown-workbench-route', 404],
  ] as const)('answers %s %s exactly once', async (method, path, status) => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const req = Object.assign(Readable.from([]), { method, url: '/lumo/api' + path, headers: {} })
    const res = { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() }
    await api(config, undefined, undefined, undefined, undefined, req as never, res as never)
    expect(res.writeHead).toHaveBeenCalledExactlyOnceWith(status, expect.objectContaining({ 'cache-control': 'no-store' }))
    expect(res.end).toHaveBeenCalledTimes(1)
    expect(fetch).not.toHaveBeenCalled()
  })
})
