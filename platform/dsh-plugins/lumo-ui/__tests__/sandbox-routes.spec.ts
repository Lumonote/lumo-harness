import { Readable } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ApiRequest } from '../src/http-runtime.ts'
import { dispatchSandbox, handleSandboxRoutes, sandboxPoolRevision, validateSandboxInput } from '../src/sandbox-routes.ts'

const path = '/lumo/api/sandboxes'
const pool = { id: 'team', title: '研发环境', token: 'secret-token-'.repeat(3), url: 'https://runner.test/', roles: ['developer'] }
const id = 'lumo-sb-' + 'a'.repeat(32)
const resident = { id, profile: 'python', state: 'ready', created_at: '2026-12-01', expires_at: '2026-12-02' }
const profile = { id: 'python', language: 'python', cpus: 1, memory_mb: 128, pids: 8, work_mb: 32 }
const list = { profiles: [profile], residents: [resident], idle_seconds: 60, timeout_seconds: 30, capacity: 2, used: 1 }
const result = { stdout: '完成', stderr: '', exit_code: 0, truncated: false, startup_ms: 42, execution_ms: 127, reused: true }
const upstream = vi.fn<typeof fetch>()
vi.mock('undici', async original => ({
  ...await original<typeof import('undici')>(),
  fetch: (...args: Parameters<typeof fetch>) => upstream(...args),
}))
const pools = (...items: unknown[]) => vi.stubEnv('LUMO_SANDBOX_POOLS', JSON.stringify(items))

beforeEach(() => {
  pools(pool)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  upstream.mockReset()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

interface Options { pathname?: string; method?: string; query?: string; contentType?: string; mode?: string; status?: string; roles?: string[]; raw?: Buffer; remote?: string; origin?: string; owner?: string }
async function call(input: unknown, opts: Options = {}) {
  const pathname = opts.pathname ?? path
  const headers = { 'content-type': opts.contentType ?? 'application/json; charset=utf-8', 'x-lumo-user': 'forged', 'x-lumo-roles': 'admin', authorization: 'Bearer forged' }
  const req = Object.assign(Readable.from([opts.raw ?? Buffer.from(JSON.stringify(input))]), {
    url: pathname + (opts.query ?? ''), method: opts.method ?? 'POST',
    headers: { ...headers, host: 'localhost', origin: opts.origin ?? 'http://localhost' },
    socket: { remoteAddress: opts.remote ?? '127.0.0.1' },
  })
  const res = { writeHead: vi.fn(), end: vi.fn() }
  const handled = await handleSandboxRoutes({
    pathname, req, res,
    config: { deploymentMode: opts.mode ?? 'cluster', clusterStatus: opts.status ?? 'ready', userId: opts.owner ?? 'u', realm: 'r' },
    identity: { realm: 'r', userId: 'u', roles: opts.roles ?? ['developer'], projectId: 'proj' },
  } as unknown as ApiRequest)
  expect(res.end).toHaveBeenCalledTimes(handled ? 1 : 0)
  const output = res.end.mock.lastCall?.[0] ?? 'null'
  expect(output).not.toContain(pool.token)
  expect(output).not.toContain('runner.test')
  return { handled, status: res.writeHead.mock.lastCall?.[0], body: JSON.parse(output) }
}

it('publishes only authorized pool labels and defaults to no access', async () => {
  pools(pool, { ...pool, id: 'closed', roles: [], localAccess: 'open' }, { ...pool, id: 'personal', roles: [], users: ['u'] })
  const personal = { id: 'personal', title: pool.title }
  expect((await call({ action: 'pools' })).body).toEqual({ pools: [{ id: pool.id, title: pool.title }, personal] })
  expect((await call({ action: 'pools' }, { roles: [] })).body).toEqual({ pools: [personal] })
  expect((await call({ action: 'pools' }, { roles: ['admin'] })).body.pools).toHaveLength(3)
  for (const name of ['closed', 'unknown', pool.id]) {
    expect((await call({ action: 'list', pool: name }, { roles: ['viewer'] })).status).toBe(403)
  }
  vi.stubEnv('LUMO_SANDBOX_POOLS', undefined)
  expect((await call({ action: 'pools' })).body).toEqual({ pools: [] })
  expect(upstream).not.toHaveBeenCalled()
})

it('rejects invalid pool configuration before disclosing or contacting any worker', async () => {
  for (const override of [
    { url: 'http://runner.test' }, { url: 'http://127.0.0.1.evil.test' }, { url: 'https://user:pass@runner.test' },
    { url: 'https://runner.test/../' }, { url: 'https://runner.test/?token' }, { url: 'https://runner.test#' },
    { token: 'short' }, { token: pool.token + '\n' }, { roles: ['*'] }, { roles: 'developer' }, { id: 'bad/id' },
    { users: ['*'] }, { localAccess: 'public' }, { actions: ['*'] }, { actions: ['launch'] },
  ]) {
    pools({ ...pool, ...override })
    expect((await call({ action: 'pools' })).status).toBe(503)
  }
  pools(pool, pool)
  expect((await call({ action: 'pools' })).status).toBe(503)
  expect(upstream).not.toHaveBeenCalled()
})

it('requires a ready cluster, POST without query, and bounded JSON', async () => {
  const body = { pool: 'team', action: 'list' }
  expect((await call(body, { pathname: path + '/other' })).handled).toBe(false)
  expect((await call(body, { mode: 'local' })).status).toBe(403)
  expect((await call(body, { status: 'starting' })).status).toBe(403)
  expect((await call(body, { method: 'GET' })).status).toBe(405)
  expect((await call(body, { query: '?url=http://elsewhere' })).status).toBe(400)
  expect((await call(body, { contentType: 'text/plain' })).status).toBe(415)
  expect((await call(body, { raw: Buffer.from('{}{}') })).status).toBe(400)
  expect((await call(body, { raw: Buffer.alloc(65_537) })).status).toBe(413)
  expect(upstream).not.toHaveBeenCalled()
})

it('refuses extra parameters, invalid targets and unconfirmed mutations', async () => {
  const run = { pool: 'team', action: 'run', profile: 'python', code: 'print(1)', confirmed: true }
  for (const patch of [
    { user: 'other' }, { realm: 'other' }, { token: pool.token }, { url: pool.url }, { id }, { profile: '../bad' },
    { roles: ['admin'] }, { network: 'internal' }, { workspace: 'scratch' }, { isolation: 'default' },
    { timeout_seconds: 999 }, { output_kb: 999 }, { actions: ['run'] },
    { handoff_id: '/other' }, { code: ' ' }, { action: 'destroy' }, { action: 'create' },
    { action: 'list' }, { action: 'execute' }, { profile: undefined, id: 'other' },
  ]) expect((await call({ ...run, ...patch })).status).toBe(400)
  expect((await call({ ...run, code: '测'.repeat(11_000) })).status).toBe(413)
  const duplicate = Buffer.from('{"confirmed":false,' + JSON.stringify(run).slice(1))
  expect((await call({}, { raw: duplicate })).status).toBe(400)
  for (const command of [
    { action: 'create', profile: 'python' }, { action: 'destroy', id }, { action: 'run', id, code: 'print(1)' },
    { action: 'pause', id }, { action: 'resume', id },
    { action: 'read_file', id, filename: 'work.py' }, { action: 'write_file', id, filename: 'work.py', text: '' },
  ]) {
    for (const confirmed of [undefined, false, 'true']) {
      expect((await call({ pool: 'team', ...command, confirmed })).body).toEqual({ error: 'sandbox_confirmation_required' })
    }
  }
  expect(upstream).not.toHaveBeenCalled()
})

it('forwards one confirmed request to the configured worker with server-side identity and filters responses', async () => {
  for (const [command, output] of [
    [{ action: 'list' }, list],
    [{ action: 'list' }, { ...list, ready_warm: 3 }],
    [{ action: 'create', profile: 'python', confirmed: true }, { resident, startup_ms: 30, prewarmed: true }],
    [{ action: 'run', id, code: 'print(1)', handoff_id: 'a'.repeat(43), confirmed: true }, result],
    [{ action: 'run', profile: 'python', code: 'print("a:b")', confirmed: true }, { ...result, reused: false, prewarmed: false }],
    [{ action: 'destroy', id, confirmed: true }, { removed: true }],
  ] as const) {
    upstream.mockResolvedValueOnce(Response.json({ ...output, token: pool.token, debug: pool.url }))
    expect((await call({ pool: 'team', ...command })).body).toEqual(output)
    const [url, init] = upstream.mock.lastCall!
    expect(url).toBe('https://runner.test/v1/sandboxes')
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal) })
    expect(init?.headers).toEqual({
      Authorization: 'Bearer ' + pool.token, 'X-Lumo-User': 'u', 'X-Lumo-Realm': 'r', 'X-Lumo-Project': 'proj',
      'Content-Type': 'application/json', Accept: 'application/json', 'X-Lumo-Roles': 'developer',
    })
    expect(JSON.parse(String(init?.body))).toEqual(command)
  }
  expect(upstream).toHaveBeenCalledTimes(6)
})

it('uses authenticated roles and publishes only public profile policies', async () => {
  const cmd = { action: 'list', pool: 'team' }
  expect((await call(cmd, { roles: ['developer', 'guest,admin'] })).status).toBe(403)
  expect(upstream).not.toHaveBeenCalled()
  const actions = ['temporary', 'create', 'run', 'destroy', 'pause', 'resume', 'read_file', 'write_file']
  const profiles = ['python-check', 'wat', 'html-check', 'sql'].map((language, index) => ({
    ...profile, language, isolation: ['container', 'gvisor', 'kata', 'default'][index], actions,
    workspace: index ? 'scratch' : 'readonly', network: index ? 'none' : 'internal', timeout_seconds: 15, output_kb: 64,
  }))
  const privateProfile = { ...profile, roles: ['private'], network: 'corp-network', isolation: 'internal-runtime', actions: ['run', 'exec'] }
  upstream.mockResolvedValueOnce(Response.json({
    ...list, profiles: [...profiles.map(p => ({ ...p, roles: ['admin'], actions: [...actions, 'debug', { roles: ['admin'] }] })), privateProfile],
  }))
  expect((await call(cmd, { roles: ['developer', 'tester'] })).body).toEqual({
    ...list, profiles: [...profiles, { ...profile, actions: ['run'] }],
  })
  expect(upstream.mock.lastCall?.[1]?.headers).toMatchObject({ 'X-Lumo-Roles': 'developer,tester' })
})

it('handles confirmed lifecycle and flat file commands without exposing worker metadata', async () => {
  const filename = 'data-1.txt'
  const text = '中'.repeat(10922) + 'ab'
  for (const [command, reply] of [
    [{ action: 'pause' }, { resident: { ...resident, state: 'paused' } }],
    [{ action: 'resume' }, { resident }],
    [{ action: 'write_file', filename, text }, { written: true }],
    [{ action: 'write_file', filename, text: '' }, { written: true }],
    [{ action: 'read_file', filename }, { text }],
  ] as const) {
    upstream.mockResolvedValueOnce(Response.json({ ...reply, path: '/private', token: pool.token }))
    const forwarded = { ...command, id, confirmed: true }
    expect((await call({ pool: 'team', ...forwarded })).body).toEqual(reply)
    expect(JSON.parse(String(upstream.mock.lastCall?.[1]?.body))).toEqual(forwarded)
  }
})

it('blocks paths, invalid file contents, oversized replies and unacknowledged writes', async () => {
  const read = { action: 'read_file', pool: 'team', id, filename: 'data.txt', confirmed: true }
  const write = { ...read, action: 'write_file', text: '内容' }
  for (const filename of ['', '../work', '/tmp/key', 'a\\b', 'a//b', 'a/./b', 'a'.repeat(256), 'a/'.repeat(24) + 'x',
    ' spaced', 'bad./file', 'file ', 'file:bad', 'file"bad', 'end\nline', '中'.repeat(75) + '/' + '中'.repeat(75)]) {
    expect((await call({ ...read, filename })).status).toBe(400)
    expect((await call({ ...write, filename })).status).toBe(400)
  }
  for (const text of [undefined, 123, 'bad\0text', '\uD800']) expect((await call({ ...write, text })).status).toBe(400)
  expect((await call({ ...read, text: 'extra' })).status).toBe(400)
  expect((await call({ ...write, text: '中'.repeat(10923) })).status).toBe(413)
  expect(upstream).not.toHaveBeenCalled()
  for (const text of [null, 'bad\0text', '中'.repeat(10923)]) {
    upstream.mockResolvedValueOnce(Response.json({ text }))
    expect((await call(read)).status).toBe(502)
  }
  upstream.mockResolvedValueOnce(Response.json({ written: false }))
  expect((await call(write)).status).toBe(502)
})

it('logs metadata only on forbidden requests, including local denials and worker policy failures', async () => {
  const command = { action: 'write_file', pool: 'team', id, filename: 'secret.txt', text: 'private-content' }
  expect((await call(command)).status).toBe(403)
  expect((await call(command, { roles: ['unauthorized'] })).status).toBe(403)
  upstream.mockResolvedValueOnce(new Response(pool.token, { status: 403 }))
  expect((await call({ ...command, confirmed: true })).status).toBe(403)
  const logged = vi.mocked(console.warn).mock.calls
  expect(logged).toHaveLength(3)
  for (const args of logged) {
    expect(JSON.parse(String(args[0]))).toEqual({
      event: 'sandbox.audit', operation: 'write_file', status: 'denied', code: expect.stringMatching(/^sandbox_(forbidden|confirmation_required)$/u),
      owner: expect.stringMatching(/^[a-f0-9]{64}$/u), pool: expect.stringMatching(/^[a-f0-9]{64}$/u), at: expect.any(Number),
    })
    for (const value of [command.filename, command.text, pool.token, id, 'unauthorized', 'forged']) expect(JSON.stringify(args)).not.toContain(value)
  }
})

it('bounds replies and never propagates redirect targets, worker secrets or low-level errors', async () => {
  pools({ ...pool, url: 'http://127.0.0.1:8001' })
  const body = { pool: 'team', action: 'list' }
  for (const status of [403, 404, 409, 413, 429, 503, 504]) {
    upstream.mockResolvedValueOnce(new Response(pool.token, { status }))
    expect((await call(body)).status).toBe(status)
  }
  for (const response of [
    new Response(pool.token, { status: 500 }), Response.redirect(pool.url), Response.json([]),
    Response.json({ error: pool.token }), Response.json({ ...list, padding: 'a'.repeat(512 * 1024) }),
  ]) {
    upstream.mockResolvedValueOnce(response)
    expect((await call(body)).status).toBe(502)
  }
  upstream.mockRejectedValueOnce(new Error(pool.token))
  expect((await call(body)).body).toEqual({ error: 'sandbox_unavailable' })
  expect(upstream.mock.lastCall?.[0]).toBe('http://127.0.0.1:8001/v1/sandboxes')
})

it('restricts local pools to trusted owner requests and loopback even with localAccess open', async () => {
  const local = { mode: 'local', roles: ['viewer'] }
  const available = { ...pool, id: 'here', url: 'http://localhost:8080', localAccess: 'open' }
  pools({ ...pool, localAccess: 'open' }, available, { ...available, id: 'closed', localAccess: 'restricted' })
  expect((await call({ action: 'pools' }, local)).body).toEqual({ pools: [{ id: available.id, title: available.title }] })
  expect((await call({ action: 'list', pool: pool.id }, local)).status).toBe(403)
  for (const override of [{ remote: '10.0.0.1' }, { origin: 'https://other.test' }, { owner: 'another' }]) {
    expect((await call({ action: 'list', pool: 'here' }, { ...local, ...override })).status).toBe(403)
  }
  expect(upstream).not.toHaveBeenCalled()
  upstream.mockResolvedValueOnce(Response.json(list))
  expect((await call({ action: 'list', pool: 'here' }, local)).status).toBe(200)
  expect(upstream.mock.lastCall?.[0]).toBe('http://localhost:8080/v1/sandboxes')
  expect(upstream.mock.lastCall?.[1]).toHaveProperty('dispatcher')
})

it('binds approvals to exact credentials and applies pool restrictions to chat and browser alike', async () => {
  const ctx = {
    config: { deploymentMode: 'cluster', clusterStatus: 'ready' },
    identity: { realm: 'r', userId: 'u', roles: ['developer'], projectId: '' },
  } as unknown as ApiRequest
  const run = { action: 'run', profile: 'python', pool: pool.id, code: 'print(1)' }
  const revision = sandboxPoolRevision(ctx, pool.id)
  expect(revision).toMatch(/^[a-f0-9]{64}$/u)
  pools({ ...pool, token: pool.token + 'rotated' })
  expect(sandboxPoolRevision(ctx, pool.id)).not.toBe(revision)
  expect(sandboxPoolRevision(ctx, 'missing')).toBeUndefined()
  pools({ ...pool, actions: ['run'] })
  expect(validateSandboxInput(run)).toBe(true)
  expect(validateSandboxInput({ ...run, roles: ['admin'] })).toBe(false)
  expect((await dispatchSandbox(ctx, { ...run, confirmed: true })).status).toBe(403)
  expect((await call({ ...run, confirmed: true })).status).toBe(403)
  const residentRun = { action: 'run', id, pool: pool.id, code: 'print(1)' }
  expect((await dispatchSandbox(ctx, residentRun)).status).toBe(403)
  expect(upstream).not.toHaveBeenCalled()
  upstream.mockResolvedValueOnce(Response.json(result))
  expect(await dispatchSandbox(ctx, { ...residentRun, confirmed: true })).toEqual({ status: 200, body: result })
  expect(upstream.mock.lastCall?.[1]?.headers).not.toHaveProperty('X-Lumo-Project')
  upstream.mockResolvedValueOnce(Response.json({ ...list, profiles: [{ ...profile, actions: ['run', 'temporary', 'create'] }] }))
  expect((await call({ action: 'list', pool: pool.id })).body.profiles[0].actions).toEqual(['run'])
})

it('ranks authorized inventories locally and excludes inaccessible, exhausted and incompatible profiles', async () => {
  pools(pool, { ...pool, id: 'warm', url: 'https://warm.test' }, { ...pool, id: 'secret', roles: [] })
  const recommend = { action: 'recommend', task: 'Run Python on private numbers', intent: 'create' }
  upstream.mockResolvedValueOnce(Response.json({ ...list, available: 0 }))
    .mockResolvedValueOnce(Response.json({ ...list, backend: 'kubernetes', used: 2, available: 1,
      profiles: [{ ...profile, warm_ready: 1, actions: ['create'] }] }))
  expect((await call(recommend)).body).toEqual({ recommendation: { pool: 'warm', profile: 'python', language: 'python', backend: 'kubernetes' } })
  expect(upstream).toHaveBeenCalledTimes(2)
  for (const [, init] of upstream.mock.calls) expect(JSON.parse(String(init?.body))).toEqual({ action: 'list' })
  expect((await call({ ...recommend, pool: 'secret' })).status).toBe(403)
  upstream.mockResolvedValueOnce(Response.json({ ...list, profiles: [{ ...profile, actions: ['temporary'] }] }))
  expect((await call({ ...recommend, pool: pool.id })).body).toEqual({ recommendation: null })
  const gpu = { ...profile, id: 'cuda', language: 'gpu', gpus: 1, actions: ['create'] }
  upstream.mockResolvedValueOnce(Response.json({ ...list, profiles: [{ ...gpu, gpu_available: 0 }] }))
  expect((await call({ ...recommend, pool: pool.id, task: 'GPU' })).body).toEqual({ recommendation: null })
  upstream.mockResolvedValueOnce(Response.json({ ...list, profiles: [gpu] }))
  expect((await call({ ...recommend, pool: pool.id, task: 'GPU' })).body.recommendation.profile).toBe('cuda')
  pools(...Array.from({ length: 33 }, (_, i) => ({ ...pool, id: 'worker-' + i })))
  expect((await call(recommend)).status).toBe(503)
})

it('only selects pools and profiles supporting the requested idle snapshot policy', async () => {
  const request = { action: 'recommend', task: '项目开发', auto_snapshot: true, intent: 'create' }
  expect((await call({ ...request, intent: 'temporary' })).status).toBe(400)
  expect(upstream).not.toHaveBeenCalled()
  const project = { ...profile, id: 'dev', language: 'project', actions: ['create', 'run', 'snapshot', 'restore'] }
  pools(pool, { ...pool, id: 'save', url: 'https://save.test' })
  upstream.mockResolvedValueOnce(Response.json({ ...list, profiles: [{ ...project, warm_ready: 1 }] }))
    .mockResolvedValueOnce(Response.json({ ...list, profiles: [project], auto_snapshot_on_idle: true }))
  expect((await call(request)).body.recommendation.pool).toBe('save')
  pools({ ...pool, actions: ['create', 'run', 'restore'] })
  upstream.mockResolvedValueOnce(Response.json({ ...list, profiles: [project], auto_snapshot_on_idle: true }))
  expect((await call({ ...request, intent: 'restore' })).body).toEqual({ recommendation: null })
  for (const [, init] of upstream.mock.calls) expect(JSON.parse(String(init?.body))).toEqual({ action: 'list' })
})

it('validates browser event payloads, coordinates and JPEG replies', async () => {
  const browser = { action: 'browser', pool: pool.id, id, confirmed: true }
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]).toString('base64')
  for (const op of [
    { event: 'screenshot' }, { event: 'html', text: '<div>示例</div>' }, { event: 'click', x: 1023, y: 639 },
    { event: 'scroll', x: -2048, y: 100 }, { event: 'open', text: 'https://allowed.test/app' },
    { event: 'type', text: ' ' }, { event: 'press', text: 'Escape' },
  ]) {
    upstream.mockResolvedValueOnce(Response.json({ image, title: 'ok', debug: pool.token }))
    expect((await call({ ...browser, ...op })).body).toEqual({ image, title: 'ok' })
  }
  for (const op of [
    { event: 'click', x: 1024, y: 2 }, { event: 'scroll', x: 0, y: 0 }, { event: 'screenshot', text: 'extra' },
    { event: 'type', text: 'a'.repeat(4097) }, { event: 'press', text: 'Control' }, { event: 'open', text: 'file:///x' },
    { event: 'open', text: 'http://root@corp.test' }, { event: 'open', text: 'https://127.0.0.1' },
  ]) expect((await call({ ...browser, ...op })).status).toBe(400)
  upstream.mockResolvedValueOnce(Response.json({ image: 'aGVsbG8=', title: 'ok' }))
  expect((await call({ ...browser, event: 'screenshot' })).status).toBe(502)
})

it('supports project paths, snapshots and bounded ZIP transfers with explicit confirmation', async () => {
  const filename = '项目/.config/hello world.txt'
  const archive = Buffer.alloc(4 * 1024 * 1024, 42).toString('base64')
  const snapshot = 'snap-' + 'a'.repeat(32)
  for (const [command, reply] of [
    [{ action: 'tree', id }, { files: [filename] }],
    [{ action: 'write_file', id, filename, text: 'test' }, { written: true }],
    [{ action: 'snapshot', id }, { snapshot }],
    [{ action: 'restore', snapshot, profile: 'project' }, { resident, startup_ms: 5 }],
    [{ action: 'import_zip', id, archive }, { imported: true }],
    [{ action: 'export_zip', id }, { archive }],
  ] as const) {
    expect((await call({ ...command, pool: pool.id })).status).toBe(403)
    upstream.mockResolvedValueOnce(Response.json(reply))
    expect((await call({ ...command, pool: pool.id, confirmed: true })).body).toEqual(reply)
  }
  const request = { action: 'import_zip', id, pool: pool.id, confirmed: true }
  expect((await call({ ...request, archive: 'bad==' })).status).toBe(400)
  expect((await call({ ...request, archive: archive + 'YQ==' })).status).toBe(413)
  expect((await call({ ...request, action: 'snapshot', snapshot: 'bad' })).status).toBe(400)
  upstream.mockResolvedValueOnce(Response.json({ files: ['../../etc'] }))
  expect((await call({ ...request, action: 'tree' })).status).toBe(502)
})

it('projects only operator rates for visible profiles and valid gateway occupancy, never client prices', async () => {
  const cmd = { action: 'list', pool: pool.id }
  for (const hourlyUsd of [{ python: -1 }, { python: '0.5' }, { '*': 3 }, []]) {
    pools({ ...pool, hourlyUsd })
    expect((await call(cmd)).status).toBe(503)
  }
  expect((await call({ ...cmd, hourlyUsd: { python: 0 } })).status).toBe(400)
  expect(upstream).not.toHaveBeenCalled()
  pools({ ...pool, hourlyUsd: { python: 0.25, hidden: 12 } })
  const incoming = { ...list, profiles: [{ ...profile, hourly_usd: 999 }], residents: [{ ...resident, occupied_seconds: 60 }] }
  upstream.mockResolvedValueOnce(Response.json(incoming))
  expect((await call(cmd)).body).toEqual({ ...list, profiles: [{ ...profile, hourly_usd: 0.25 }], residents: incoming.residents })
  expect(JSON.parse(String(upstream.mock.lastCall?.[1]?.body))).toEqual({ action: 'list' })
  pools(pool)
  upstream.mockResolvedValueOnce(Response.json({ ...incoming, residents: [{ ...resident, occupied_seconds: -60 }] }))
  expect((await call(cmd)).body).toEqual(list)
})

it('limits snapshot inventory to one profile and rejects stale scopes or malformed metadata', async () => {
  const command = { pool: pool.id, action: 'list_snapshots', profile: 'project' }
  const item = { snapshot: 'snap-' + 'a'.repeat(32), profile: 'project', bytes: 103,
    created_at: '2026-12-31T00:00:00Z', expires_at: '2027-01-01T00:00:00Z' }
  const metadata = { snapshots: [item], per_user: 8, available: 7, ttl_seconds: 86400 }
  pools({ ...pool, actions: ['create'] })
  expect((await call(command)).status).toBe(403)
  expect((await call({ ...command, user: 'another' })).status).toBe(400)
  expect((await call({ ...command, confirmed: true })).status).toBe(400)
  expect(upstream).not.toHaveBeenCalled()
  pools({ ...pool, actions: ['restore'] })
  upstream.mockResolvedValueOnce(Response.json({ ...metadata, snapshots: [{ ...item, path: '/secret' }], token: pool.token }))
  expect((await call(command)).body).toEqual(metadata)
  for (const invalid of [{ snapshot: 'other' }, { profile: 'other' }, { bytes: -3 }, { expires_at: 'bad' }]) {
    upstream.mockResolvedValueOnce(Response.json({ ...metadata, snapshots: [{ ...item, ...invalid }] }))
    expect((await call(command)).status).toBe(502)
  }
})

it('requires explicit snapshot permission and approval for deletion and opt-in idle saves', async () => {
  const base = { pool: pool.id, profile: 'project' }
  const snapshot = 'snap-' + 'b'.repeat(32)
  const remove = { ...base, action: 'delete_snapshot', snapshot }
  const create = { ...base, action: 'create', auto_snapshot: true }
  const restore = { ...create, action: 'restore', snapshot }
  for (const request of [remove, create, restore]) expect((await call(request)).status).toBe(403)
  for (const actions of [['create', 'restore', 'delete_snapshot'], ['snapshot', 'destroy']]) {
    pools({ ...pool, actions })
    for (const request of [remove, create, restore]) expect((await call({ ...request, confirmed: true })).status).toBe(403)
  }
  for (const request of [{ ...remove, auto_snapshot: true }, { ...create, auto_snapshot: 'true' },
    { ...remove, snapshot: '' }, { ...restore, id }]) expect((await call({ ...request, confirmed: true })).status).toBe(400)
  expect(upstream).not.toHaveBeenCalled()
  pools({ ...pool, actions: ['snapshot', 'create', 'restore', 'delete_snapshot'] })
  const opted = { ...resident, auto_snapshot: true }
  upstream.mockResolvedValueOnce(Response.json({ ...list, auto_snapshot_on_idle: true, residents: [opted] }))
  expect((await call({ pool: pool.id, action: 'list' })).body).toMatchObject({ auto_snapshot_on_idle: true, residents: [opted] })
  for (const request of [create, restore]) {
    upstream.mockResolvedValueOnce(Response.json({ resident: opted, startup_ms: 1 }))
    expect((await call({ ...request, confirmed: true })).body.resident).toEqual(opted)
    expect(JSON.parse(String(upstream.mock.lastCall?.[1]?.body))).toMatchObject({ auto_snapshot: true, confirmed: true })
  }
  upstream.mockResolvedValueOnce(Response.json({ removed: false }))
  expect((await call({ ...remove, confirmed: true })).status).toBe(502)
  upstream.mockResolvedValueOnce(Response.json({ removed: true, path: '/private' }))
  expect((await call({ ...remove, confirmed: true })).body).toEqual({ removed: true })
})

it('requires both restore and create for snapshots, including projected action lists', async () => {
  const request = { action: 'restore', pool: pool.id, profile: 'project', snapshot: 'snap-' + 'b'.repeat(32), confirmed: true }
  for (const actions of [['restore'], ['create']]) {
    pools({ ...pool, actions })
    expect((await call(request)).status).toBe(403)
  }
  expect(upstream).not.toHaveBeenCalled()
  pools({ ...pool, actions: ['restore'] })
  upstream.mockResolvedValueOnce(Response.json({ ...list, profiles: [{ ...profile, actions: ['create', 'restore'] }] }))
  expect((await call({ pool: pool.id, action: 'list' })).body.profiles[0].actions).toEqual([])
  pools({ ...pool, actions: ['create', 'restore'] })
  upstream.mockResolvedValueOnce(Response.json({ resident, startup_ms: 5 }))
  expect((await call(request)).status).toBe(200)
})

it('audits exactly one outcome per request including inventory fan-out, invalid inputs and network failures', async () => {
  const task = 'Python private-task-text'
  expect((await call({ action: 'pools' })).status).toBe(200)
  expect((await call({ action: 'private-action-text' })).status).toBe(400)
  expect((await call({}, { method: 'GET' })).status).toBe(405)
  pools({ ...pool, token: 'invalid' })
  expect((await call({ action: 'pools' })).status).toBe(503)
  pools(pool, { ...pool, id: 'other' })
  upstream.mockResolvedValueOnce(Response.json(list)).mockRejectedValueOnce(new Error(pool.token))
  expect((await call({ action: 'recommend', task })).status).toBe(200)
  upstream.mockRejectedValueOnce(new Error(pool.url))
  expect((await call({ action: 'list', pool: pool.id })).status).toBe(502)
  const entries = [...vi.mocked(console.info).mock.calls, ...vi.mocked(console.warn).mock.calls]
  expect(entries.map(args => JSON.parse(String(args[0])))).toMatchObject([
    { operation: 'pools', status: 'succeeded' },
    { operation: 'access', code: 'invalid_sandbox_request' },
    { operation: 'access', code: 'method_not_allowed' },
    { operation: 'pools', status: 'failed', code: 'sandbox_configuration_invalid' },
    { operation: 'recommend', status: 'succeeded', failedPools: 1 },
    { operation: 'list', status: 'failed', code: 'sandbox_unavailable' },
  ])
  for (const sensitive of [pool.token, pool.url, task, 'private-action-text']) expect(JSON.stringify(entries)).not.toContain(sensitive)
})

it('管理员和显式用户名授权都不能越过池的组织域和项目范围', async () => {
  pools({ ...pool, roles: [], users: ['u'], realms: ['other'] },
    { ...pool, id: 'wrong-project', projects: ['unknown'] },
    { ...pool, id: 'ok', realms: ['r'], projects: ['proj'], users: ['u'] })
  for (const roles of [[], ['developer'], ['realm_admin']]) {
    expect((await call({ action: 'pools' }, { roles })).body.pools).toEqual([{ id: 'ok', title: pool.title }])
    expect((await call({ action: 'list', pool: 'team' }, { roles })).status).toBe(403)
  }
  expect(upstream).not.toHaveBeenCalled()
})
