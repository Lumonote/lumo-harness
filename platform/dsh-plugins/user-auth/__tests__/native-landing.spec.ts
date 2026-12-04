import { IncomingMessage, ServerResponse, type Server } from 'node:http'
import { Duplex } from 'node:stream'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { createAuthProxy } from '../src/proxy.ts'
import { GovernanceApiError, type GovernanceAuthClient } from '../src/client.ts'
import type { AuthenticatedSessionTransport } from '../src/session-transport.ts'

// Exercise the real HTTP server request listener without opening a local port.
async function request(server: Server, path: string, options: { token?: string; method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<{ status: number; body: string; location: string | undefined }> {
  let raw = ''
  const socket = new Duplex({ read() {}, write(chunk, _encoding, done) { raw += String(chunk); done() } })
  const req = new IncomingMessage(socket as never)
  req.method = options.method ?? 'GET'; req.url = path
  req.headers = { ...(options.token ? { cookie: `lumo_auth_session=${options.token}` } : {}), ...options.headers }
  req.complete = true
  if (options.body !== undefined) req.push(JSON.stringify(options.body))
  req.push(null)
  const res = new ServerResponse(req)
  res.assignSocket(socket as never)
  let body = ''
  const originalEnd = res.end.bind(res)
  res.end = ((chunk: string | Buffer | undefined) => { body += String(chunk ?? ''); return originalEnd(chunk) }) as typeof res.end
  const finished = new Promise<void>((resolve, reject) => { res.once('finish', resolve); res.once('error', reject) })
  server.emit('request', req, res)
  await finished
  socket.destroy()
  return { status: res.statusCode, body, location: raw.match(/^location:\s*(.+)$/imu)?.[1]?.trim() }
}

describe.each([true, false])('native login destination with sessionTransport=%s', owned => {
  it.each(['exchange', 'refresh'])('selects the authenticated workbench after native %s', async action => {
    const token = `native-${action}-token`
    const principal = { realm: 'realm-a', user_id: 'alice', username: 'alice', display_name: 'Alice', roles: [], session_expires_at: '2099-01-01T00:00:00Z' }
    const session = vi.fn(async (value: string) => {
      if (value === 'wrong-realm') return { ...principal, realm: 'realm-b' }
      if (value !== token) throw new GovernanceApiError(401, 'invalid_session', 'Invalid session')
      return principal
    })
    const nativeAuth = vi.fn(async () => ({ token, refresh_token: 'rotated-refresh', expires_at: principal.session_expires_at }))
    const proxy = createAuthProxy({ host: '127.0.0.1', port: 0, secureCookie: false, clusterMode: true, realm: 'realm-a', projectId: 'p', identityAssertionSecret: 's'.repeat(32), upstreamPort: 1, publicBaseUrl: 'https://server.example', client: { session, nativeAuth } as unknown as GovernanceAuthClient, ...(owned ? { sessionTransport: {} as AuthenticatedSessionTransport } : {}), logger: { info() {}, warn() {}, error() {} } })
    const input = { origin: 'https://server.example', window_id: 'server-window', ...(action === 'exchange' ? { code: 'code', verifier: 'verifier' } : { refresh_token: 'refresh' }) }
    const authentication = await request(proxy, `/auth/native/${action}`, { method: 'POST', headers: { 'x-lumo-native-request': '1' }, body: input })
    expect(authentication.status, authentication.body).toBe(200)
    expect(nativeAuth).toHaveBeenCalledWith(action, { ...input, realm: 'realm-a' })
    const installedToken = JSON.parse(authentication.body).token as string
    // Fresh exchange and refresh share perform's one cookie-install branch.
    // Follow that actual destination into the public HTTP handler.
    const source = readFileSync(new URL('../../../desktop/src/server_login.rs', import.meta.url), 'utf8')
    const destination = source.match(/\.navigate\(\s*format!\("\{origin\}([^\"]*)"\)/)?.[1]
    expect(destination).toBeDefined()
    const landed = await request(proxy, destination!, { token: installedToken })
    expect(landed.status, landed.body).toBe(303)
    expect(landed.location).toBe(owned ? '/lumo/chat' : '/?lumo=collaboration')
    expect(destination).not.toBe('/auth/login')
    expect(session).toHaveBeenCalledWith(token)
    if (owned) {
      const workbench = await request(proxy, landed.location!, { token: installedToken })
      expect(workbench.status, workbench.body).toBe(200)
      expect(workbench.body).toContain('/lumo/chat.js')
      const shared = await request(proxy, '/', { token: installedToken })
      expect(shared.status).toBe(403)
      expect(shared.body).toContain('shared_owner_transport_disabled')
    }
    for (const invalid of [undefined, 'invalid-token', 'wrong-realm']) {
      const denied = await request(proxy, destination!, invalid ? { token: invalid } : {})
      expect(denied.status, denied.body).toBe(401)
      expect(denied.location).toBeUndefined()
    }
    session.mockRejectedValueOnce(new GovernanceApiError(401, 'revoked_session', 'Revoked session'))
    const revoked = await request(proxy, destination!, { token: installedToken })
    expect(revoked.status).toBe(401)
    expect(revoked.location).toBeUndefined()
  })
})
