import { randomBytes } from 'node:crypto'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAuthProxy, listenAuthProxy, closeAuthProxy } from '../src/proxy.ts'
import { GovernanceApiError, type GovernanceAuthClient } from '../src/client.ts'
import { completeNativeBridge, nativeBridgeCookie, parseNativeBridge } from '../src/native-auth.ts'
const opaque = () => randomBytes(32).toString('base64url')
const principal = { realm: 'r', user_id: 'alice', roles: [], username: 'alice', display_name: 'Alice', session_expires_at: '2099-01-01' }
const result = { token: opaque(), principal, expires_at: '2099-01-01' }

describe('native browser bridge validation', () => {
  it('keeps bridge secrets HttpOnly and accepts only a bound loopback code callback', async () => {
    const id = opaque(), browser = opaque(), code = opaque(), state = opaque()
    const cookie = nativeBridgeCookie(id, browser, true)
    expect(cookie).toContain('HttpOnly; SameSite=Lax; Secure; Max-Age=300')
    expect(cookie).not.toContain(result.token)
    expect(parseNativeBridge(`${id}.${browser}`)).toEqual({ id, browser })
    for (const bad of [id, `${id}.${browser}.extra`, `${id}.short`]) expect(() => parseNativeBridge(bad)).toThrow()
    const nativeAuth = vi.fn(async () => ({ redirect_uri: `http://127.0.0.1:34567/lumo-native/callback?code=${code}&state=${state}` }))
    const options = { client: { nativeAuth } as unknown as GovernanceAuthClient, realm: 'r', publicBaseUrl: 'https://server.example/', secureCookie: true }
    await expect(completeNativeBridge(options, `${id}.${browser}`, result)).resolves.toContain(code)
    expect(nativeAuth).toHaveBeenCalledWith('complete', { id, browser, realm: 'r', origin: 'https://server.example', token: result.token })
    for (const redirect_uri of [`https://evil.example/?code=${code}&state=${state}`, `http://127.0.0.1:34567/other?code=${code}&state=${state}`, `http://127.0.0.1:34567/lumo-native/callback?code=${code}&state=${state}&state=${state}`]) {
      nativeAuth.mockResolvedValueOnce({ redirect_uri }); await expect(completeNativeBridge(options, `${id}.${browser}`, result)).rejects.toThrow()
    }
  })
})
const group = process.env.LUMO_AUTH_PROXY_TEST === '1' ? describe : describe.skip
group('native login and SCIM public HTTP boundary', () => {
  let server: Server | undefined
  afterEach(async () => { if (server) await closeAuthProxy(server); vi.restoreAllMocks() })
  async function fixture() {
    const id = opaque()
    const nativeAuth = vi.fn(async (action: string) => action === 'prepare' ? { id, expires_in: 300 } : action === 'complete' ? { redirect_uri: `http://127.0.0.1:34567/lumo-native/callback?code=${opaque()}&state=${opaque()}` } : { revoked: true })
    const scim = vi.fn(async () => new Response('{"schemas":[],"id":"user"}', { status: 200, headers: { ETag: 'W/"2"' } }))
    const completeOIDCLogin = vi.fn(async () => result)
    const client = { nativeAuth, scim, completeOIDCLogin, session: vi.fn(async () => { throw new GovernanceApiError(401, 'expired', 'expired') }) } as unknown as GovernanceAuthClient
    server = createAuthProxy({ host: '127.0.0.1', port: 0, secureCookie: false, clusterMode: true, realm: 'r', projectId: 'p', identityAssertionSecret: 'a'.repeat(32), upstreamPort: 1, publicBaseUrl: 'https://server.example', client, logger: { info() {}, warn() {}, error() {} } })
    return { base: `http://127.0.0.1:${await listenAuthProxy(server, '127.0.0.1', 0)}`, nativeAuth, scim, completeOIDCLogin, id }
  }
  it('pins the native origin and realm and rejects browser or caller-supplied identity', async () => {
    const f = await fixture(), input = { origin: 'https://server.example', window_id: 'window', state: opaque(), challenge: opaque(), redirect_uri: 'http://127.0.0.1:34567/lumo-native/callback' }
    const headers = { 'content-type': 'application/json', 'x-lumo-native-request': '1' }
    const response = await fetch(f.base + '/auth/native/prepare', { method: 'POST', headers, body: JSON.stringify(input) })
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ authorization_url: `https://server.example/auth/native/start?id=${f.id}` })
    expect(f.nativeAuth).toHaveBeenCalledWith('prepare', { ...input, realm: 'r' })
    for (const extra of [{ origin: 'https://evil.example' }, { realm: 'other' }, { token: 'injected' }]) {
      const denied = await fetch(f.base + '/auth/native/prepare', { method: 'POST', headers, body: JSON.stringify({ ...input, ...extra }) }); expect(denied.status).toBe(400)
    }
    for (const extra of [{ origin: 'https://server.example' }, { 'sec-fetch-site': 'same-origin' }]) {
      const denied = await fetch(f.base + '/auth/native/prepare', { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(input) }); expect(denied.status).toBe(403)
    }
    expect(f.nativeAuth).toHaveBeenCalledTimes(1)
  })
  it('binds browser start once and sends only code/state to native callback', async () => {
    const f = await fixture()
    const start = await fetch(`${f.base}/auth/native/start?id=${f.id}`, { redirect: 'manual' })
    expect(start.status).toBe(302); expect(start.headers.get('location')).toBe('/auth/oidc/start')
    const bridgeCookie = start.headers.get('set-cookie')!.split(';')[0]!
    expect(bridgeCookie).toMatch(/^lumo_native_login=/)
    const callback = await fetch(`${f.base}/auth/oidc/callback?state=${opaque()}&code=provider-code`, { redirect: 'manual', headers: { cookie: `${bridgeCookie}; lumo_auth_oidc=${opaque()}` } })
    expect(callback.status).toBe(303); expect(callback.headers.get('location')).toContain('http://127.0.0.1:34567/lumo-native/callback?')
    expect(callback.headers.get('set-cookie')).not.toContain(result.token)
    expect(callback.headers.get('set-cookie')).not.toContain('lumo_auth_session=')
    expect(callback.headers.get('referrer-policy')).toBe('no-referrer')
  })
  it('forwards SCIM conditional writes only to the configured realm and preserves ETag', async () => {
    const f = await fixture()
    const response = await fetch(f.base + '/scim/v2/Groups/group', { method: 'PATCH', headers: { authorization: 'Bearer provisioning-secret', 'content-type': 'application/scim+json', 'if-match': 'W/"1"', 'x-lumo-realm': 'evil' }, body: '{"Operations":[]}' })
    expect(response.status).toBe(200); expect(response.headers.get('etag')).toBe('W/"2"'); expect(response.headers.get('content-type')).toBe('application/scim+json')
    expect(f.scim).toHaveBeenCalledWith('r', 'Groups/group', 'PATCH', 'provisioning-secret', '{"Operations":[]}', 'W/"1"')
    const denied = await fetch(f.base + '/scim/v2/Users'); expect(denied.status).toBe(401); expect(f.scim).toHaveBeenCalledTimes(1)
  })
})
