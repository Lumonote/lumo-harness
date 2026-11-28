import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allowedConnectedPath, ConnectedServers, connectedOrigin } from '../src/connected-servers.ts'

const directories: string[] = []
const alice = { realm: 'local', userId: 'alice', roles: ['user'] }
const bob = { ...alice, userId: 'bob' }
const principal = { provider: 'lumo-governance', realm: 'org-a', userId: 'u-alice', roles: ['member'], displayName: 'Alice', username: 'alice' }
const json = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init)
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'lumo-connected-')); directories.push(dir)
  let valid = true
  const calls: Array<{ url: string; init: RequestInit }> = []
  const request = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init })
    const path = new URL(String(url)).pathname
    if (path === '/auth/captcha') return json({ image: 'cG5n', prompt: '按顺序点击 1 2 3', expires_in: 180 }, { headers: { 'set-cookie': 'lumo_auth_captcha=challenge; HttpOnly' } })
    if (path === '/auth/login') return new Response(null, { status: 302, headers: { location: '/', 'set-cookie': 'lumo_auth_session=private_session_token_123456789; HttpOnly' } })
    if (path === '/auth/account') return valid ? json(principal) : json({ error: 'expired' }, { status: 401 })
    if (path === '/auth/logout') return new Response(null, { status: 204 })
    return json({ projects: [], viewer: principal })
  }) as typeof fetch
  const file = join(dir, 'connections.json'), service = new ConnectedServers(file, request)
  const login = async (identity = alice, origin = 'https://team.example.com') => {
    const challenge = await service.challenge(identity, { origin, name: 'Team' })
    return service.login(identity, { challengeId: challenge.id, username: 'alice', password: 'test-password', captcha: '0,1,2', mfa: '' })
  }
  return { service, file, calls, login, revoke: () => { valid = false } }
}
describe('connected server authority', () => {
  it('keeps remote credentials backend-only and persists independent account scopes', async () => {
    const f = fixture(), connection = await f.login()
    expect(connection.account?.realm).toBe('org-a')
    expect(JSON.stringify(connection)).not.toContain('private_session')
    expect(f.service.list(bob)).toEqual([])
    await expect(f.service.verify(bob, connection.id)).rejects.toMatchObject({ status: 404 })
    expect(statSync(f.file).mode & 0o777).toBe(0o600)
    expect(readFileSync(f.file, 'utf8')).not.toContain('test-password')
    const other = await f.login(alice, 'https://other.example.com')
    expect(other.id).not.toBe(connection.id)
  })
  it('rejects challenges reused by a different local account and consumes once', async () => {
    const f = fixture(), challenge = await f.service.challenge(alice, { origin: 'https://team.example.com', name: 'Team' })
    const input = { challengeId: challenge.id, username: 'alice', password: 'password', captcha: '0,1,2', mfa: '' }
    await expect(f.service.login(bob, input)).rejects.toMatchObject({ status: 409 })
    await f.service.login(alice, input)
    await expect(f.service.login(alice, input)).rejects.toMatchObject({ status: 409 })
  })
  it('revalidates account before every call and removes access after server revocation', async () => {
    const f = fixture(), connection = await f.login()
    await f.service.forward(alice, connection.id, '/lumo/api/projects/directory')
    f.revoke()
    const count = f.calls.filter(call => call.url.includes('/projects/')).length
    await expect(f.service.forward(alice, connection.id, '/lumo/api/projects/directory')).rejects.toMatchObject({ status: 401 })
    expect(f.calls.filter(call => call.url.includes('/projects/'))).toHaveLength(count)
    expect(f.service.list(alice)[0]?.authenticated).toBe(false)
  })
  it('forwards only the remote session and preserves the submission idempotency key', async () => {
    const f = fixture(), connection = await f.login()
    await f.service.forward(alice, connection.id, '/lumo/api/delegations', 'POST', Buffer.from('{}'), { 'idempotency-key': 'request-one', authorization: 'Bearer forged', 'x-lumo-realm': 'forged' })
    const call = f.calls.at(-1)!
    expect(call.init.redirect).toBe('manual')
    expect(call.init.headers).toMatchObject({ cookie: 'lumo_auth_session=private_session_token_123456789', 'idempotency-key': 'request-one' })
    expect(call.init.headers).not.toHaveProperty('authorization')
    expect(call.init.headers).not.toHaveProperty('x-lumo-realm')
    await f.service.logout(alice, connection.id)
    await expect(f.service.verify(alice, connection.id)).rejects.toMatchObject({ status: 401 })
  })
  it('allows HTTPS and loopback tunnels, rejects credentials, redirects and arbitrary proxy paths', () => {
    expect(connectedOrigin('http://127.0.0.1:4567')).toBe('http://127.0.0.1:4567')
    for (const origin of ['http://server.example.com', 'https://user:pass@team.example.com', 'https://team.example.com/path', 'https://team.example.com/?token=x']) expect(() => connectedOrigin(origin)).toThrow()
    for (const path of ['//evil.example.com', '/lumo/api/../runtime', '/lumo/api/tasks/%2e%2e/secret', '/lumo/api/skillhub/install']) expect(allowedConnectedPath(path, 'POST')).toBe(false)
  })
  it('allows raw task artifacts and forwards only their content metadata', async () => {
    const f = fixture(), connection = await f.login(), path = '/lumo/api/tasks/task/runs/run/artifacts'
    expect(allowedConnectedPath(path, 'POST')).toBe(true)
    expect(allowedConnectedPath(`${path}/complete`, 'POST')).toBe(false)
    await f.service.forward(alice, connection.id, path, 'POST', Buffer.from('patch bytes'), { 'content-type': 'text/x-diff', 'x-lumo-file-name': 'changes.patch', 'x-lumo-realm': 'forged' })
    expect(f.calls.at(-1)?.init.headers).toMatchObject({ 'content-type': 'text/x-diff', 'x-lumo-file-name': 'changes.patch' })
    expect(f.calls.at(-1)?.init.headers).not.toHaveProperty('x-lumo-realm')
    expect(Buffer.from(f.calls.at(-1)!.init.body as Uint8Array).toString()).toBe('patch bytes')
    await f.service.forward(alice, connection.id, '/lumo/api/delegations', 'POST', Buffer.from('{}'), { 'content-type': 'text/html', 'x-lumo-file-name': 'wrong' })
    expect(f.calls.at(-1)?.init.headers).toMatchObject({ 'content-type': 'application/json' })
    expect(f.calls.at(-1)?.init.headers).not.toHaveProperty('x-lumo-file-name')
  })
})
