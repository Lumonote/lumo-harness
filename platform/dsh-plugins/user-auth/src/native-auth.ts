import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { GovernanceAuthClient, LoginResponse } from './client.ts'

export const NATIVE_COOKIE = 'lumo_native_login'
const opaque = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value)
export function nativeBridgeCookie(id: string, browser: string, secure: boolean, clear = false): string {
  return `${NATIVE_COOKIE}=${clear ? '' : `${id}.${browser}`}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=${clear ? '0' : '300'}`
}
export function parseNativeBridge(value: string | undefined): { id: string; browser: string } | undefined {
  if (!value) return
  const [id, browser, ...tail] = value.split('.')
  if (!opaque(id) || !opaque(browser) || tail.length) throw Error('Invalid native bridge')
  return { id, browser }
}
type Options = { client: GovernanceAuthClient; realm: string; publicBaseUrl?: string; secureCookie: boolean; clusterMode?: boolean }
export async function completeNativeBridge(options: Options, cookie: string | undefined, result: LoginResponse): Promise<string | undefined> {
  const bridge = parseNativeBridge(cookie)
  if (!bridge) return
  const response = await options.client.nativeAuth<{ redirect_uri: string }>('complete', { ...bridge, realm: options.realm, origin: options.publicBaseUrl ? new URL(options.publicBaseUrl).origin : undefined, token: result.token })
  const target = new URL(response.redirect_uri)
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port || target.pathname !== '/lumo-native/callback' || target.username || target.password || target.hash || target.searchParams.size !== 2 || !opaque(target.searchParams.get('code')) || !opaque(target.searchParams.get('state'))) throw Error('Invalid native callback')
  return target.href
}
export async function handleNativeAuth(req: IncomingMessage, res: ServerResponse, url: URL, options: Options): Promise<boolean> {
  if (!url.pathname.startsWith('/auth/native/')) return false
  const reply = (status: number, value: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(value)) }
  if (!options.clusterMode || !options.publicBaseUrl) { reply(503, { error: 'native_login_unavailable' }); return true }
  const origin = new URL(options.publicBaseUrl).origin
  try {
    if (req.method === 'GET' && url.pathname === '/auth/native/start') {
      const id = url.searchParams.get('id')
      if (!opaque(id) || url.searchParams.size !== 1) throw Error('Invalid login')
      const browser = randomBytes(32).toString('base64url')
      await options.client.nativeAuth('bind', { id, browser, realm: options.realm, origin })
      res.writeHead(302, { Location: '/auth/oidc/start', 'Set-Cookie': nativeBridgeCookie(id, browser, options.secureCookie), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); res.end(); return true
    }
    const action = url.pathname.slice('/auth/native/'.length)
    // Native HTTP clients carry no browser Origin. Browser requests cannot mint
    // durable refresh credentials through cookies or cross-origin form posts.
    if (req.method !== 'POST' || req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined || req.headers['x-lumo-native-request'] !== '1' || !['prepare', 'exchange', 'refresh', 'revoke'].includes(action)) { reply(403, { error: 'native_request_required' }); return true }
    const chunks: Buffer[] = []; let size = 0
    for await (const chunk of req) { size += chunk.length; if (size > 8192) throw Error('Too large'); chunks.push(Buffer.from(chunk)) }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('Invalid body')
    const input = body as Record<string, unknown>
    if (input.origin !== origin || typeof input.window_id !== 'string' || !input.window_id || input.window_id.length > 160) throw Error('Invalid binding')
    const fields = action === 'prepare' ? ['origin', 'window_id', 'redirect_uri', 'state', 'challenge'] : action === 'exchange' ? ['origin', 'window_id', 'code', 'verifier'] : ['origin', 'window_id', 'refresh_token']
    if (Object.keys(input).some(key => !fields.includes(key))) throw Error('Unexpected field')
    const result = await options.client.nativeAuth<Record<string, unknown>>(action, { ...input, realm: options.realm })
    reply(200, action === 'prepare' ? { ...result, authorization_url: `${origin}/auth/native/start?id=${encodeURIComponent(String(result.id))}` } : result)
  } catch (error) {
    const status = error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' ? error.status : 400
    reply(status >= 500 ? 503 : status === 401 ? 401 : 400, { error: status >= 500 ? 'native_login_unavailable' : 'native_login_invalid' })
  }
  return true
}

export async function handleSCIM(req: IncomingMessage, res: ServerResponse, url: URL, options: Options): Promise<boolean> {
  if (!url.pathname.startsWith('/scim/v2/')) return false
  const send = (status: number, body: string, etag?: string) => { res.writeHead(status, { 'Content-Type': 'application/scim+json', 'Cache-Control': 'no-store', ...(etag ? { ETag: etag } : {}) }); res.end(body) }
  const token = req.headers.authorization?.match(/^Bearer ([^\s]+)$/u)?.[1]
  const path = url.pathname.slice('/scim/v2/'.length)
  if (!options.clusterMode || !token || token.length > 4096 || !/^(?:Users|Groups)(?:\/[A-Za-z0-9_-]{1,160})?$|^ServiceProviderConfig$/u.test(path) || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method ?? '')) { send(401, JSON.stringify({ schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: '401', detail: 'Invalid provisioning request' })); return true }
  try {
    const chunks: Buffer[] = []; let size = 0
    for await (const chunk of req) { size += chunk.length; if (size > 1024 * 1024) throw Error('Too large'); chunks.push(Buffer.from(chunk)) }
    const response = await options.client.scim(options.realm, path + url.search, req.method!, token, size ? Buffer.concat(chunks).toString('utf8') : undefined, typeof req.headers['if-match'] === 'string' ? req.headers['if-match'] : undefined)
    send(response.status, response.status === 204 ? '' : await response.text(), response.headers.get('etag') ?? undefined)
  } catch (error) {
    const status = error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' ? error.status : 400
    send(status, JSON.stringify({ schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: String(status), detail: 'Provisioning request rejected' }))
  }
  return true
}
