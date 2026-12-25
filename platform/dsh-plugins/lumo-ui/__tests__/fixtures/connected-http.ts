import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAuthProxy, listenAuthProxy, closeAuthProxy } from '../../../user-auth/src/proxy.ts'
import { GovernanceAuthClient, type Principal } from '../../../user-auth/src/client.ts'
import { ConnectedServers, ConnectionError } from '../../src/connected-servers.ts'
import { ConnectedProjects } from '../../src/connected-projects.ts'
import { CONNECTED_PREFIX, connectedServerRoute } from '../../src/connected-server-api.ts'
import { resolveRequestIdentity, type RequestIdentity } from '../../src/identity.ts'

export const localAlice = { realm: 'local', userId: 'alice', roles: ['user'] }
export const localBob = { ...localAlice, userId: 'bob' }
const secret = 'connected-http-assertion-secret-123456789'
function latch() { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve }); return { promise, release } }
function paused() { const entered = latch(), resume = latch(); return { entered: entered.promise, release: resume.release, wait: async () => { entered.release(); await resume.promise } } }
export async function readBody(req: IncomingMessage, maxBytes = 4 << 20) {
  const parts: Buffer[] = []; let length = 0
  for await (const value of req) { const bytes = Buffer.from(value); length += bytes.length; if (length > maxBytes) throw new ConnectionError(413, '请求超过限制'); parts.push(bytes) }
  return Buffer.concat(parts)
}
const send = (res: ServerResponse, code: number, value?: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(value === undefined ? undefined : JSON.stringify(value)) }

/** Real HTTP at the local route, formal AuthProxy, governance client and remote application boundaries. */
export async function connectedHTTP() {
  const directory = mkdtempSync(join(tmpdir(), 'connected-http-'))
  const listeners: Server[] = []
  const sessions = new Map<string, Principal>()
  const calls: Array<{ path: string; method: string; identity: RequestIdentity; headers: IncomingMessage['headers']; body: string }> = []
  let authStatus = 200, logoutStatus = 204, apiStatus = 200, projectStatus = 'active'
  let sessionPause: ReturnType<typeof paused> | undefined, apiPause: ReturnType<typeof paused> | undefined
  const listen = async (server: Server) => { listeners.push(server); return `http://127.0.0.1:${await listenAuthProxy(server, '127.0.0.1', 0)}` }
  const guarded = (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) => createServer((req, res) => { void handler(req, res).catch(() => { if (!res.headersSent) send(res, 500, { error: 'fixture_error' }); else res.destroy() }) })
  const governance = await listen(guarded(async (req, res) => {
    if (req.headers.authorization !== 'Bearer governance-test-token') { send(res, 401); return }
    const path = new URL(req.url!, 'http://local').pathname
    if (path === '/v1/auth/captcha') { send(res, 200, { id: 'captcha-' + randomUUID(), image: 'cG5n', prompt: '输入图中数字', expires_in: 180 }); return }
    if (path === '/v1/auth/login') {
      const body = JSON.parse((await readBody(req)).toString())
      if (!body.captcha_id?.startsWith('captcha-') || body.captcha_code !== '1234' || body.password !== 'test-password' || !['alice', 'bob'].includes(body.username)) { send(res, 401, { error: 'invalid_login' }); return }
      const principal: Principal = { realm: 'org-a', user_id: 'u-' + body.username, username: body.username, display_name: body.username.toUpperCase(), roles: ['member'], session_expires_at: '2099-01-01T00:00:00Z' }
      const token = 'session_' + randomUUID(); sessions.set(token, principal)
      send(res, 200, { token, principal, expires_at: principal.session_expires_at }); return
    }
    const token = req.headers['x-lumo-session'] as string, principal = sessions.get(token)
    if (path === '/v1/auth/session') {
      const hold = sessionPause; sessionPause = undefined
      if (hold) await hold.wait()
      if (authStatus !== 200 || !principal) { send(res, authStatus === 200 ? 401 : authStatus, { error: 'invalid_session' }); return }
      send(res, 200, { principal }); return
    }
    if (path === '/v1/auth/logout') { if (logoutStatus === 204) sessions.delete(token); send(res, logoutStatus); return }
    send(res, 404)
  }))
  const upstream = await listen(guarded(async (req, res) => {
    const identity = resolveRequestIdentity(req, { identityAssertionSecret: secret, ...localAlice })
    const path = req.url!, body = (await readBody(req)).toString()
    calls.push({ path, method: req.method!, identity, headers: req.headers, body })
    const hold = apiPause; apiPause = undefined; if (hold) await hold.wait()
    if (apiStatus !== 200) { send(res, apiStatus, { error: 'denied' }); return }
    if (path === '/lumo/api/projects/private-project') { send(res, 403, { error: 'project_denied' }); return }
    if (path === '/lumo/api/projects/project-one') { send(res, 200, { project: { id: 'project-one', name: 'Project One', status: projectStatus } }); return }
    send(res, 200, { accepted: true, viewer: identity, path, body })
  }))
  const origin = await listen(createAuthProxy({ host: '127.0.0.1', port: 0, secureCookie: false, clusterMode: true, realm: 'org-a', identityAssertionSecret: secret,
    upstreamPort: Number(new URL(upstream).port), client: new GovernanceAuthClient(governance, 'governance-test-token', 5_000), logger: { info() {}, warn() {}, error() {} } }))
  const file = join(directory, 'connections.json'), service = new ConnectedServers(file), bindingFile = join(directory, 'bindings.json'), projects = new ConnectedProjects(bindingFile, service)
  const local = await listen(guarded(async (req, res) => {
    // Test-only outer authentication: the production handler receives its verified identity from the host.
    const identity = req.headers['x-test-local-user'] === 'bob' ? localBob : localAlice
    if (!await connectedServerRoute(req, res, identity, { servers: service, projects, engines: () => [{ id: 'codex', available: true }], readBody, readJson: async request => JSON.parse((await readBody(request)).toString()) })) send(res, 404)
  }))
  const call = (path = '', init: RequestInit = {}, identity = localAlice) => fetch(`${local}${CONNECTED_PREFIX}${path}`, { ...init, headers: { 'x-lumo-connection-request': '1', 'x-test-local-user': identity.userId, ...init.headers } })
  const login = async (username = 'alice', identity = localAlice) => {
    const challenge = await service.challenge(identity, { origin, name: 'Formal server' })
    return service.login(identity, { challengeId: challenge.id, username, password: 'test-password', captcha: '1234', mfa: '' })
  }
  return { directory, file, bindingFile, origin, local, service, projects, sessions, calls, call, login,
    setAuthStatus: (status: number) => { authStatus = status }, setLogoutStatus: (status: number) => { logoutStatus = status }, setAPIStatus: (status: number) => { apiStatus = status }, setProjectStatus: (status: string) => { projectStatus = status },
    pauseSession: () => { sessionPause = paused(); return sessionPause }, pauseAPI: () => { apiPause = paused(); return apiPause },
    close: async () => { sessionPause?.release(); apiPause?.release(); await Promise.all(listeners.map(closeAuthProxy)); rmSync(directory, { recursive: true, force: true }) },
  }
}
