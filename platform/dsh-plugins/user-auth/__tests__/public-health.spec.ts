import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAuthProxy, closeAuthProxy } from '../src/proxy.ts'
import type { GovernanceAuthClient } from '../src/client.ts'

const describeHttp = process.env['LUMO_AUTH_PROXY_TEST'] === '1' ? describe : describe.skip
const health = { schema: 1, service: 'lumo-server', version: '1.2.3', dshSha: 'a'.repeat(40), mode: 'cluster', ready: true, executionReady: true, dependencies: { scheduler: true } }
describeHttp('public health through the authenticated listener', () => {
  const servers: Server[] = []
  afterEach(async () => { for (const server of servers.splice(0)) await closeAuthProxy(server) })
  async function listen(server: Server) {
    servers.push(server)
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    return (server.address() as AddressInfo).port
  }
  async function fixture(body: unknown = health, status = 200) {
    const seen: Array<{ path: string | undefined; headers: IncomingHttpHeaders }> = []
    const upstreamPort = await listen(createServer((req, res) => {
      seen.push({ path: req.url, headers: req.headers })
      res.writeHead(status, { 'set-cookie': 'secret=upstream', location: 'https://private.example' })
      res.end(JSON.stringify(body))
    }))
    const session = vi.fn(), carrierCookie = vi.fn()
    const proxy = createAuthProxy({ host: '127.0.0.1', port: 0, upstreamPort, secureCookie: false, realm: 'realm', identityAssertionSecret: 'internal-secret',
      client: { session } as unknown as GovernanceAuthClient, carrierCookie, logger: { info() {}, warn() {}, error() {} } })
    return { base: `http://127.0.0.1:${await listen(proxy)}`, seen, session, carrierCookie }
  }
  it('needs no login, sends no caller credentials and projects only health metadata', async () => {
    const f = await fixture({ ...health, token: 'private-server-token', account: 'alice' })
    const response = await fetch(`${f.base}/lumo/healthz`, { headers: { authorization: 'Bearer attacker', cookie: 'lumo_auth_session=private', 'x-lumo-identity': 'spoofed' } })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(health)
    expect(response.headers.get('set-cookie')).toBeNull(); expect(response.headers.get('location')).toBeNull()
    expect(f.seen).toHaveLength(1); expect(f.seen[0]!.path).toBe('/lumo/healthz')
    for (const key of ['authorization', 'cookie', 'x-lumo-identity']) expect(f.seen[0]!.headers[key]).toBeUndefined()
    expect(f.session).not.toHaveBeenCalled(); expect(f.carrierCookie).not.toHaveBeenCalled()
  })
  it('rejects query routing and mutations without contacting the upstream', async () => {
    const f = await fixture()
    expect((await fetch(`${f.base}/lumo/healthz?url=https://other.example`)).status).toBe(400)
    expect((await fetch(`${f.base}/lumo/healthz`, { method: 'POST', body: 'payload' })).status).toBe(405)
    expect(f.seen).toHaveLength(0)
  })
  it.each([[404, health], [200, { ...health, service: 'other' }], [200, { ...health, dependencies: { scheduler: false } }], [200, { ...health, padding: 'x'.repeat(17_000) }]])('fails closed for invalid upstream health %s', async (status, body) => {
    const f = await fixture(body, status)
    expect((await fetch(`${f.base}/lumo/healthz`)).status).toBe(503)
  })
})
