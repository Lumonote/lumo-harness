import { fetch, type RequestInit, type Response } from 'undici'
import { connectionDispatcher, connectionScope } from './connection-network.ts'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { RequestIdentity } from './identity.ts'

export interface ServerAccount { realm: string; userId: string; roles: string[]; displayName: string; username: string }
export interface ServerConnection { id: string; name: string; origin: string; account?: ServerAccount; authenticated: boolean }
interface StoredConnection extends ServerConnection { owner: string; cookie?: string }
interface Challenge { owner: string; origin: string; name: string; cookie: string; expiresAt: number }
export class ConnectionError extends Error { constructor(readonly status: number, message: string) { super(message) } }
const ownerKey = (identity: RequestIdentity) => JSON.stringify([identity.realm, identity.userId])
const idPattern = /^[A-Za-z0-9_.:-]{1,160}$/u
const accountKey = (account: ServerAccount) => JSON.stringify([account.realm, account.userId])

function parseOrigin(value: unknown): string {
  if (typeof value !== 'string' || value.length > 512 || /[\\\s]/u.test(value)) throw new ConnectionError(422, '服务器地址无效')
  let url: URL
  try { url = new URL(value) } catch { throw new ConnectionError(422, '服务器地址无效') }
  const loopback = ['localhost', '[::1]'].includes(url.hostname) || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/u.test(url.hostname)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new ConnectionError(422, '使用 HTTPS 服务器或本机 HTTP 隧道地址')
  return url.origin
}
function allowedScope(origin: string) {
  const scope = connectionScope(new URL(origin))
  if (!scope) throw new ConnectionError(403, '该服务器地址不在允许的网络范围内')
  return scope
}
export function connectedOrigin(value: unknown): string {
  const origin = parseOrigin(value)
  allowedScope(origin)
  return origin
}
function account(value: unknown): ServerAccount {
  const v = value as Record<string, unknown> | null
  if (!v || v.provider !== 'lumo-governance' || typeof v.realm !== 'string' || !idPattern.test(v.realm) || typeof v.userId !== 'string' || !idPattern.test(v.userId)
    || !Array.isArray(v.roles) || v.roles.length > 64 || !v.roles.every(r => typeof r === 'string' && idPattern.test(r))) throw new ConnectionError(502, '服务器未返回已验证的 Lumo 账号')
  return { realm: v.realm, userId: v.userId, roles: v.roles as string[], displayName: typeof v.displayName === 'string' ? v.displayName : v.userId, username: typeof v.username === 'string' ? v.username : v.userId }
}
function storedAccount(value: unknown): ServerAccount {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('服务器账号存储无效')
  return account({ ...value, provider: 'lumo-governance' })
}
function cookie(response: Response, name: string): string | undefined {
  return response.headers.getSetCookie().map(value => value.split(';')[0]!).find(value => value.startsWith(`${name}=`) && value.length > name.length + 1)
}
async function limitedBody(response: Response, limit = 4 << 20): Promise<Buffer> {
  const reader = response.body?.getReader(); if (!reader) return Buffer.alloc(0)
  const parts: Uint8Array[] = []; let length = 0
  try { for (;;) { const { done, value } = await reader.read(); if (done) break; length += value.length; if (length > limit) throw new ConnectionError(502, '服务器响应超过限制'); parts.push(value) } }
  finally { await reader.cancel().catch(() => {}) }
  return Buffer.concat(parts)
}
async function json(response: Response): Promise<unknown> {
  const bytes = await limitedBody(response)
  try { return JSON.parse(bytes.toString()) } catch { throw new ConnectionError(502, '服务器响应格式无效') }
}

/** Credentials stay in the authenticated local backend, never in browser storage or model context. */
export class ConnectedServers {
  private records: StoredConnection[] = []
  private challenges = new Map<string, Challenge>()
  private loginEpochs = new Map<string, number>()
  constructor(private readonly path: string, private readonly request: typeof fetch = fetch) {
    if (existsSync(path)) {
      const data: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (!Array.isArray(data) || data.length > 100 || data.some(v => !v || typeof v.id !== 'string' || !idPattern.test(v.id) || typeof v.owner !== 'string' || typeof v.name !== 'string' || parseOrigin(v.origin) !== v.origin || (v.cookie !== undefined && !/^lumo_auth_session=[A-Za-z0-9_-]{16,512}$/u.test(v.cookie)))) throw new Error('服务器连接存储损坏，已保留原文件')
      this.records = data.map(value => ({ ...value, ...(value.account ? { account: storedAccount(value.account) } : {}), authenticated: Boolean(value.cookie) }))
      if (this.records.some(value => value.cookie && !value.account) || new Set(this.records.map(value => JSON.stringify([value.owner, value.id]))).size !== this.records.length) throw new Error('服务器连接存储损坏，已保留原文件')
      chmodSync(path, 0o600)
    }
  }
  private save() {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    const temp = `${this.path}.${randomUUID()}.tmp`
    writeFileSync(temp, JSON.stringify(this.records), { mode: 0o600 }); renameSync(temp, this.path)
  }
  private public(record: StoredConnection): ServerConnection { return { id: record.id, name: record.name, origin: record.origin, authenticated: Boolean(record.cookie), ...(record.account ? { account: structuredClone(record.account) } : {}) } }
  list(identity: RequestIdentity): ServerConnection[] { return this.records.filter(r => r.owner === ownerKey(identity)).map(r => this.public(r)) }
  private owned(identity: RequestIdentity, id: string): StoredConnection {
    const found = this.records.find(r => r.id === id && r.owner === ownerKey(identity)); if (!found) throw new ConnectionError(404, '服务器连接不存在'); return found
  }
  private current(identity: RequestIdentity, record: StoredConnection, token: string) {
    if (this.owned(identity, record.id) !== record || record.cookie !== token) throw new ConnectionError(401, '服务器登录已变化，请重新操作')
  }
  private invalidate(record: StoredConnection) { delete record.cookie; record.authenticated = false; this.save() }
  private async call(origin: string, path: string, init: RequestInit = {}): Promise<Response> {
    // Reapply policy to persisted records too, without making a previously
    // configured private server prevent the entire address book from opening.
    const transport = { dispatcher: connectionDispatcher(allowedScope(origin)) }
    return this.request(`${origin}${path}`, { ...init, ...transport, redirect: 'manual', signal: init.signal ?? AbortSignal.timeout(20_000), headers: { accept: 'application/json', origin, ...init.headers } })
  }
  async challenge(identity: RequestIdentity, input: { origin?: unknown; name?: unknown }) {
    const origin = connectedOrigin(input.origin)
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 60) throw new ConnectionError(422, '服务器名称无效')
    for (const [key, item] of this.challenges) if (item.expiresAt < Date.now()) this.challenges.delete(key)
    if (this.challenges.size >= 32) throw new ConnectionError(429, '登录验证过多，请稍后重试')
    const response = await this.call(origin, '/auth/captcha')
    if (!response.ok) throw new ConnectionError(502, '服务器登录验证暂不可用')
    const body = await json(response) as Record<string, unknown>, savedCookie = cookie(response, 'lumo_auth_captcha')
    if (!savedCookie || typeof body.image !== 'string' || !/^[A-Za-z0-9+/=]+$/u.test(body.image) || typeof body.prompt !== 'string' || body.prompt === 'puzzle-v1') throw new ConnectionError(502, '服务器不支持 Lumo 登录验证')
    const id = randomUUID()
    this.challenges.set(id, { owner: ownerKey(identity), origin, name: input.name.trim(), cookie: savedCookie, expiresAt: Date.now() + 180_000 })
    return { id, image: body.image, prompt: body.prompt, expiresIn: Math.min(180, typeof body.expires_in === 'number' ? body.expires_in : 180) }
  }
  async login(identity: RequestIdentity, input: Record<string, unknown>): Promise<ServerConnection> {
    const pending = typeof input.challengeId === 'string' ? this.challenges.get(input.challengeId) : undefined
    if (!pending || pending.owner !== ownerKey(identity) || pending.expiresAt <= Date.now()) throw new ConnectionError(409, '验证码已过期，请刷新')
    for (const key of ['username', 'password', 'captcha', 'mfa']) if (typeof input[key] !== 'string' || (input[key] as string).length > 512) throw new ConnectionError(422, '登录参数无效')
    const loginKey = JSON.stringify([pending.owner, pending.origin]), epoch = this.loginEpochs.get(loginKey) ?? 0
    this.challenges.delete(input.challengeId as string)
    const response = await this.call(pending.origin, '/auth/login', { method: 'POST', headers: { cookie: pending.cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: input.username as string, password: input.password as string, captcha: input.captcha as string, mfa: input.mfa as string }).toString() })
    const token = cookie(response, 'lumo_auth_session')
    if (![200, 204, 302, 303].includes(response.status) || !token || !/^lumo_auth_session=[A-Za-z0-9_-]{16,512}$/u.test(token)) throw new ConnectionError(response.headers.get('location')?.includes('locked') ? 429 : 401, '登录未完成，请检查账号、验证码与动态验证码')
    const verified = await this.call(pending.origin, '/auth/account', { headers: { cookie: token } })
    if (!verified.ok) throw new ConnectionError(401, '服务器账号验证失败')
    const principal = account(await json(verified))
    if ((this.loginEpochs.get(loginKey) ?? 0) !== epoch) {
      await this.call(pending.origin, '/auth/logout', { method: 'POST', headers: { cookie: token, 'x-lumo-auth-request': '1' } }).catch(() => {})
      throw new ConnectionError(409, '登录期间连接已退出，请重新登录')
    }
    const id = createHash('sha256').update(JSON.stringify([pending.origin, principal.realm, principal.userId])).digest('hex')
    const record: StoredConnection = { id, owner: pending.owner, name: pending.name, origin: pending.origin, cookie: token, account: principal, authenticated: true }
    this.records = [...this.records.filter(r => r.id !== id || r.owner !== pending.owner), record]; this.save()
    return this.public(record)
  }
  private async verified(identity: RequestIdentity, id: string) {
    const record = this.owned(identity, id)
    if (!record.cookie || !record.account) throw new ConnectionError(401, '请登录该服务器')
    const token = record.cookie
    const response = await this.call(record.origin, '/auth/account', { headers: { cookie: token } })
    this.current(identity, record, token)
    if (response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400)) { this.invalidate(record); throw new ConnectionError(401, '服务器登录已失效，请重新登录') }
    if (!response.ok) throw new ConnectionError(503, '服务器身份服务暂不可用')
    const current = account(await json(response))
    this.current(identity, record, token)
    if (accountKey(current) !== accountKey(record.account)) { this.invalidate(record); throw new ConnectionError(401, '服务器身份已变化，请重新登录') }
    record.account = current
    return { record, token, account: current }
  }
  async verify(identity: RequestIdentity, id: string): Promise<ServerConnection & { account: ServerAccount }> {
    const { record, account, token } = await this.verified(identity, id)
    this.current(identity, record, token)
    return { ...this.public(record), account: structuredClone(account) }
  }
  async logout(identity: RequestIdentity, id: string): Promise<void> {
    const record = this.owned(identity, id)
    const token = record.cookie
    const loginKey = JSON.stringify([record.owner, record.origin])
    this.loginEpochs.set(loginKey, (this.loginEpochs.get(loginKey) ?? 0) + 1)
    // Local authority ends immediately, even if the remote server cannot confirm revocation.
    this.invalidate(record)
    if (token) {
      try {
        const response = await this.call(record.origin, '/auth/logout', { method: 'POST', headers: { cookie: token, 'x-lumo-auth-request': '1' } })
        if (![200, 204, 401].includes(response.status)) throw new Error('remote logout unconfirmed')
      } catch { throw new ConnectionError(503, '已断开本机连接；服务器退出尚未确认，可在服务器账号设置中撤销该会话') }
    }
  }
  async forward(identity: RequestIdentity, id: string, path: string, method = 'GET', body?: Buffer, headers: Record<string, string> = {}) {
    if (!allowedConnectedPath(path, method)) throw new ConnectionError(403, '该接口不属于协作连接')
    const { record, token } = await this.verified(identity, id)
    this.current(identity, record, token)
    const artifactUpload = method === 'POST' && /^\/lumo\/api\/tasks\/[^/?]+\/runs\/[^/?]+\/artifacts$/u.test(path)
    const outgoing: Record<string, string> = { cookie: token, ...(body ? { 'content-type': 'application/json' } : {}), ...('idempotency-key' in headers ? { 'idempotency-key': headers['idempotency-key']! } : {}) }
    if (artifactUpload) {
      if (headers['content-type']) outgoing['content-type'] = headers['content-type']
      if (headers['x-lumo-file-name']) outgoing['x-lumo-file-name'] = headers['x-lumo-file-name']
    }
    const response = await this.call(record.origin, path, { method, headers: outgoing, ...(body ? { body: new Uint8Array(body) } : {}) })
    this.current(identity, record, token)
    if (response.status === 401) { this.invalidate(record); throw new ConnectionError(401, '服务器登录已失效，请重新登录') }
    if (response.status >= 300 && response.status < 400) throw new ConnectionError(502, '服务器发生跳转，请核对连接地址')
    const bytes = await limitedBody(response, 16 << 20)
    this.current(identity, record, token)
    return { status: response.status, body: bytes, contentType: response.headers.get('content-type') ?? 'application/json' }
  }
}

export function allowedConnectedPath(path: string, method: string): boolean {
  if (!path.startsWith('/lumo/api/') || /[\\#\s]/u.test(path)) return false
  const url = new URL(path, 'http://local')
  if (url.pathname !== path.split('?')[0] || /%(?:25|2f|5c|2e)/iu.test(url.pathname)) return false
  const root = url.pathname.slice('/lumo/api/'.length)
  if (method === 'POST' && /^projects\/[A-Za-z0-9_.:-]{1,160}\/plans$/u.test(root)) return true
  if (method === 'POST' && /^tasks\/[A-Za-z0-9_.:-]+\/runs\/[A-Za-z0-9_.:-]+\/artifacts$/u.test(root)) return true
  if (method === 'GET' && /^(?:capabilities|projects(?:\/.*)?|workers(?:\/.*)?|agent-presets(?:\/.*)?|organization|scheduler\/clusters|delegations(?:\/.*)?|tasks(?:\/.*)?|sessions\/[^/]+\/control|collaboration(?:\/.*)?|knowledge(?:\/.*)?)$/u.test(root)) return true
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && /^(?:delegations(?:\/.*)?|tasks\/[^/]+\/runs\/[^/]+\/(?:review-tasks|reviews|memory-candidates)|sessions\/[^/]+\/control|collaboration\/.*|projects\/[^/]+\/memories(?:\/.*)?|knowledge\/memory(?:\/.*)?)$/u.test(root)) return true
  return false
}
