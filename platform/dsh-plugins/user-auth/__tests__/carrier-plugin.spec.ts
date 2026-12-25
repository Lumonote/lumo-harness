import { createServer, request } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as Token from '@deepseek-ai/dsh-host-authentication-token'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import * as UserAuth from '../src/index.ts'
import { closeAuthProxy, listenAuthProxy } from '../src/proxy.ts'

function provideBrowserCredentials(ctx: Context): void {
  // The signer and login revocation ledger persist independent records.
  const records = new Map<string, unknown>()
  ctx.provide('credentials' as never, {
    readRecord: (key: string) => Promise.resolve(records.get(key)),
    async modifyRecord(key: string, mutate: (current: unknown) => Promise<unknown>) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
    deleteRecord: (key: string) => { records.delete(key); return Promise.resolve() },
  } as never)
}

const describeProxy = process.env['LUMO_AUTH_PROXY_TEST'] === '1' ? describe : describe.skip
const browserHeaders = { cookie: 'lumo_auth_session=governance-session' }

describeProxy('user-auth plugin with current Harness token authentication', () => {
  const closers: Array<() => Promise<unknown>> = []
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close()
    vi.restoreAllMocks()
  })

  async function start() {
    const governance = createServer((req, res) => {
      if (req.url !== '/v1/auth/session' || req.headers['x-lumo-session'] !== 'governance-session') {
        res.writeHead(401).end()
        return
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ principal: {
        realm: 'dev', user_id: 'admin', username: 'admin', display_name: 'Admin',
        roles: ['admin'], session_expires_at: new Date(Date.now() + 60_000).toISOString(),
      } }))
    })
    const governancePort = await listenAuthProxy(governance, '127.0.0.1', 0)
    closers.push(() => closeAuthProxy(governance))

    const ctx = new Context()
    closers.push(() => ctx.fiber.dispose())
    ctx.provide('logger', { info() {}, warn() {}, error() {} } as never)
    provideBrowserCredentials(ctx)
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 }).await()
    await ctx.plugin({ inject: [...Connection.inject], apply: Connection.apply }).await()
    // Other providers can publish entries first. Only this WebServer's root
    // token entry is usable for the server-side cookie exchange.
    ctx.on('webserver/entry-url', (base, entries) => {
      for (const url of [
        'not a URL', 'http://127.0.0.1:1/?token=foreign',
        `${base}/other?token=wrong-path`, `${base}/?token=`,
        `${base}/?token=first&token=second`, base,
      ]) entries.push({ label: 'unrelated', url, open: true })
    })
    // Register user-auth before the token provider to exercise lazy discovery.
    const printed = vi.spyOn(console, 'log').mockImplementation(() => {})
    await ctx.plugin(UserAuth, {
      host: '127.0.0.1', port: 0, governanceUrl: `http://127.0.0.1:${governancePort}`,
      controlPlaneToken: 'control', realm: 'dev', identityAssertionSecret: 'x'.repeat(32),
    }).await()
    const announcement = printed.mock.calls.find(([value]) => String(value).startsWith('lumo auth: '))?.[0]
    expect(announcement).toMatch(/^lumo auth: http:\/\/127\.0\.0\.1:\d+$/u)
    const base = String(announcement).slice('lumo auth: '.length)
    await ctx.plugin(Token, { cookieMaxAgeDays: 30 }).await()
    ctx.webServer.register({ kind: 'exact', path: '/', handler(_req, res, peer) {
      res.setHeader('content-type', 'text/html')
      res.end(`<html>workbench:${peer?.principal.kind}</html>`)
    } })
    ctx.webServer.registerUpgrade({ path: '/test-upgrade', handler(_req, socket, _head, peer) {
      socket.end(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\nX-Test-Principal: ${peer?.principal.kind}\r\n\r\n`)
    } })
    return { base, ctx }
  }

  it('exchanges the public entry URL and serves the workbench after governance login', async () => {
    const { base, ctx } = await start()
    // No old connection.authenticatedUrl API is installed by this Harness.
    expect(ctx.connection).not.toHaveProperty('authenticatedUrl')
    const response = await fetch(`${base}/?lumo=collaboration`, { headers: browserHeaders })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('<html>workbench:owner</html>')
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(response.url).not.toContain('token=')
    expect((await fetch(base)).status).toBe(401)
    expect((await fetch(base, { headers: { cookie: 'lumo_auth_session=invalid' } })).status).toBe(401)
    expect((await fetch(ctx.webServer.getOrigin())).status).toBe(401)
  })

  it('authenticates the initial upgrade through the same server-side handoff', async () => {
    const { base } = await start()
    const result = await new Promise<{ status: number; principal?: string | string[] }>((resolve, reject) => {
      const req = request(`${base}/test-upgrade`, {
        headers: { ...browserHeaders, connection: 'Upgrade', upgrade: 'test', origin: base },
      })
      req.on('upgrade', (res, socket) => {
        socket.destroy()
        resolve({ status: res.statusCode ?? 0, principal: res.headers['x-test-principal'] })
      })
      req.on('response', res => { res.resume(); resolve({ status: res.statusCode ?? 0 }) })
      req.on('error', reject)
      req.setTimeout(5000, () => req.destroy(new Error('upgrade timed out')))
      req.end()
    })
    expect(result).toEqual({ status: 101, principal: 'owner' })
  })
})
