import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import * as Token from '@deepseek-ai/dsh-host-authentication-token'
import type { WebEntryUrl, WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { provideBrowserCredentials } from '../../../../deepseek-harness/packages/client/connection/tests/browser-credentials.ts'
import { computerUseHandler, type ComputerUseSnapshot } from '../src/computer-use-api.ts'
import { registerHostFeatureRoutes } from '../src/host-feature-routes.ts'

const authority = '127.0.0.1:3080'
function req(path: string, cookie?: string, method = 'GET', origin = `http://${authority}`): IncomingMessage {
  return Object.assign(Readable.from(method === 'POST' ? [Buffer.from('{"sessionId":"session-1","controlRevision":0}')] : []), {
    method, url: path, headers: { host: authority, origin, ...(cookie ? { cookie } : {}), 'content-type': 'application/json' },
  }) as IncomingMessage
}
function response() {
  const result = { status: 0, headers: {} as Record<string, string>, body: '' }
  const res = { setHeader(name: string, value: string) { result.headers[name] = value }, writeHead(status: number, headers?: Record<string, string>) { result.status = status; Object.assign(result.headers, headers) }, end(value?: string) { result.body = value ?? '' } } as unknown as ServerResponse
  return { res, result }
}

it('accepts a real signed upstream browser cookie and rejects launch tokens, tampering, and API operator cookies', async () => {
  const ctx = new Context()
  provideBrowserCredentials(ctx)
  const routes: WebRoute[] = []
  ctx.provide('webServer', { protocol: 'http:', host: '127.0.0.1', port: 3080, register: (route: WebRoute) => { routes.push(route); return () => {} }, tapIndex: () => () => {} } as never)
  const fiber = ctx.plugin({ inject: [...Connection.inject], apply: Connection.apply })
  try {
    await fiber.await()
    await ctx.plugin(Token, { cookieMaxAgeDays: 30 }).await()
    const entries: WebEntryUrl[] = []
    ctx.emit(ctx.webServer, 'webserver/entry-url', `http://${authority}`, entries)
    const connection = ctx.get('connection')!
    const snapshot: ComputerUseSnapshot = { enabled: false, phase: 'disabled', authorizedSessionId: null, ownerSessionId: null, startedAt: null, lastActivityAt: null, inFlight: 0, events: [] }
    const enable = vi.fn(() => ({ ...snapshot, phase: 'ready' as const, enabled: true, authorizedSessionId: 'session-1' }))
    ctx.provide('lumoComputerUse', { snapshot: () => snapshot, enable, stop: () => snapshot } as never)
    ctx.provide('computerUse', { providerName: 'dsh-cua' } as never)
    let handler: ReturnType<typeof computerUseHandler>
    ctx.provide('lumoRemoteComputerUse', { list: () => [] } as never)
    await ctx.plugin({ inject: ['webServer'], apply(scope: Context) {
      registerHostFeatureRoutes(scope, true)
      handler = computerUseHandler(scope, true, 'darwin', '23.0.0')
    } }).await()
    async function check(request: IncomingMessage, status: number) {
      const reply = response()
      await handler(request, reply.res)
      expect(reply.result.status, reply.result.body).toBe(status)
    }
    await check(req('/lumo/api/computer-use/enable', undefined, 'POST'), 401)
    const launch = new URL(entries[0]!.url)
    expect(launch.searchParams.has('token')).toBe(true)
    await check(req(`/lumo/api/computer-use/enable${launch.search}`, undefined, 'POST'), 401)
    const exchange = response()
    await ctx.waterfall('webserver/request', req(`${launch.pathname}${launch.search}`), exchange.res, async () => {})
    const cookie = exchange.result.headers['set-cookie']?.split(';')[0]
    expect(cookie).toBeTruthy()
    await check(req('/lumo/api/computer-use/enable', `${cookie!}!`, 'POST'), 401)
    await check(req('/lumo/api/computer-use/enable', cookie, 'POST', 'https://attacker.test'), 403)
    const apiLaunch = new URL(launch)
    apiLaunch.pathname = '/connect'
    const apiExchange = response()
    await routes.find(route => route.path === '/connect')!.handler(req(`${apiLaunch.pathname}${apiLaunch.search}`), apiExchange.res)
    const apiCookie = apiExchange.result.headers['set-cookie']?.split(';')[0]
    expect(apiCookie).toBeTruthy()
    expect(connection.admit(req('/lumo/api/computer-use', apiCookie))).toHaveProperty('peer')
    await check(req('/lumo/api/computer-use/enable', apiCookie, 'POST'), 403)
    for (const [path, browserStatus] of [
      ['/lumo/api/computer-use', 200], ['/lumo/api/remote-computer', 200],
      ['/lumo/api/desktop-pet/receipts/claim', 405], // An authenticated GET cannot create a receipt.
    ] as const) {
      const route = routes.find(row => path.startsWith(row.path) && row.path.startsWith('/lumo/'))!
      for (const [value, status] of [[apiCookie, 403], [cookie, browserStatus]] as const) {
        const reply = response()
        await route.handler(req(path, value), reply.res)
        expect(reply.result.status, `${path} ${reply.result.body}`).toBe(status)
      }
    }
    expect(enable).not.toHaveBeenCalled()
    await check(req('/lumo/api/computer-use/enable', cookie, 'POST'), 200)
    expect(enable).toHaveBeenCalledExactlyOnceWith('session-1')
    // The in-process owner Peer is no longer proof of a browser login either.
    connection.authentication.register({ authenticate: () => connection.browserPeer })
    await check(req('/lumo/api/computer-use/enable', undefined, 'POST'), 403)
    expect(enable).toHaveBeenCalledOnce()
  } finally { await fiber.dispose(); await ctx.fiber.dispose() }
})

it('keeps local routes mounted without a token provider and accepts only the standalone browser Peer', async () => {
  const ctx = new Context()
  const routes: WebRoute[] = []
  ctx.provide('webServer', { register(route: WebRoute) { routes.push(route); return () => {} } } as never)
  ctx.provide('lumoComputerUse', { snapshot: () => ({ enabled: false }) } as never)
  try {
    await ctx.plugin({ inject: ['webServer'], apply(scope: Context) { registerHostFeatureRoutes(scope, true) } }).await()
    const path = '/lumo/api/computer-use'
    const route = routes.find(row => row.path === path)!
    async function status() {
      const reply = response()
      await route.handler(req(path), reply.res)
      return reply.result.status
    }
    expect(await status()).toBe(503)
    const browserPeer = {}
    let peer = browserPeer
    ctx.provide('connection', { browserPeer, admit: () => ({ peer }) } as never)
    expect(await status()).toBe(200)
    peer = {}
    expect(await status()).toBe(403)
  } finally { await ctx.fiber.dispose() }
})
