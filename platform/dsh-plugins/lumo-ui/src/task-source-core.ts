import { fetch, type Response } from 'undici'
import { connectionDispatcher, connectionScope } from './connection-network.ts'

// The wire catalog contains descriptors only. Secrets and read closures belong to the host.
export type TaskSourceId = string
export interface TaskSourceField {
  key: string
  label: string
  placeholder?: string
  required?: boolean
  secret?: boolean
  hint?: string
  options?: string[]
}
export interface TaskSourceCapability {
  id: string
  label: string
  kind: 'work' | 'ops'
  groupLabel: string
  itemLabel: string
  configured: boolean
  setup?: string
}
export interface TaskSourceAction {
  id: string
  label: string
  fields: TaskSourceField[]
  configured: boolean
  allowed: boolean
  setup?: string
}
export interface TaskSourcePermissions {
  reads: string[]
  actions: string[]
  roles: string[]
}
export interface TaskSource {
  id: TaskSourceId
  provider: string
  label: string
  description: string
  configured: boolean
  setup: string
  capabilities: TaskSourceCapability[]
  actions?: TaskSourceAction[]
  fields?: TaskSourceField[]
  profile?: { values: Record<string, string>; hasSecret: boolean; permissions?: TaskSourcePermissions }
}
export interface SourceCapability extends Omit<TaskSourceCapability, 'configured'> {
  read?: ((signal: AbortSignal) => Promise<TaskSourceData>) | undefined
}
export interface TaskSourceAdapter extends Pick<TaskSource, 'id' | 'label' | 'description' | 'setup'> {
  capabilities: SourceCapability[]
}
export interface TaskSourceProject { id: string; title: string; url?: string | undefined }
export interface TaskSourceTask extends TaskSourceProject {
  projectId?: string | undefined
  state?: string | undefined
  description?: string | undefined
}
export interface TaskSourceData { projects: TaskSourceProject[]; tasks: TaskSourceTask[] }

export const maxBytes = 4 * 1024 * 1024
export type Row = Record<string, unknown>
export const object = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {}
export const field = (v: unknown, max = 240) => typeof v === 'string' || typeof v === 'number'
  ? String(v).replace(/[\x00-\x1F\x7F]+/gu, ' ').trim().slice(0, max) : ''
export function rows(v: unknown): Row[] {
  if (!Array.isArray(v)) throw new Error('Unexpected response')
  return v.slice(0, 50).map(object)
}
export function link(raw: unknown, origin: string): string | undefined {
  if (typeof raw !== 'string' || raw.length > 2048) return
  try {
    const url = new URL(raw)
    if (url.origin === origin && !url.username && !url.password) return url.origin + url.pathname
  } catch { /* Ignore invalid provider links. */ }
}
export class TaskSourceError extends Error {}

// The requests below contain only fixed list queries. No prompt, local project name or user text is forwarded.
export async function request(url: string, headers: Record<string, string>, signal: AbortSignal, body?: Row, privateHost = false): Promise<unknown> {
  const response = await fetch(url, {
    ...(privateHost ? { dispatcher: connectionDispatcher('private') } : {}),
    redirect: 'error', signal, headers: { Accept: 'application/json', ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    if (response.status === 401 || response.status === 403) throw new TaskSourceError('认证失败或权限不足，请检查账号和读取权限。')
    if (response.status === 429) throw new TaskSourceError('请求过于频繁，请稍后重试。')
    throw new Error('Service unavailable')
  }
  return responseJSON(response)
}

export async function responseJSON(response: Response): Promise<unknown> {
  if (!response.body) return
  const bytes: Buffer[] = []
  const reader = response.body.getReader()
  let size = 0
  while (true) {
    const next = await reader.read()
    if (next.done) break
    size += next.value.byteLength
    if (size > maxBytes) { await reader.cancel(); throw new TaskSourceError('来源返回的数据过大，请稍后重试。') }
    bytes.push(Buffer.from(next.value))
  }
  return size ? JSON.parse(Buffer.concat(bytes).toString('utf8')) : undefined
}

export function readTimeout(env: NodeJS.ProcessEnv): number {
  const raw = env.LUMO_TASK_SOURCE_TIMEOUT?.trim() || ''
  return /^(?:[1-9]|[1-5]\d|60)$/u.test(raw) ? Number(raw) : 15
}

export function readLimit(env: NodeJS.ProcessEnv): number {
  const raw = env.LUMO_TASK_SOURCE_LIMIT?.trim() || '50'
  return /^[1-9]\d?$/u.test(raw) ? Math.min(50, Number(raw)) : 50
}

// A prefix can move an API behind a reverse proxy, but cannot change the authority,
// introduce traversal or append request parameters. "/" mounts it at the root.
export function apiPrefix(raw: string | undefined, fallback: string): string | undefined {
  const value = raw?.trim() || fallback
  if (!value) return ''
  if (value.length > 512 || !/^\/(?:[\w.~-]+\/)*[\w.~-]*$/u.test(value) || value.split('/').some(part => part === '.' || part === '..')) return
  return value.replace(/\/$/u, '')
}

export function serverBase(raw: string | undefined): string | undefined {
  const value = raw?.trim()
  if (!value || value.length > 1024 || !/^https:\/\/[^/]+/iu.test(value) || /[\\?#@\s%\x00-\x1f\x7f]/u.test(value)) return
  try {
    const url = new URL(value)
    const start = value.indexOf('/', 'https://'.length)
    const path = apiPrefix(start === -1 ? '' : value.slice(start), '')
    if (path === undefined || url.username || url.password || connectionScope(url, url.origin) !== 'private') return
    return url.origin + path
  } catch { return }
}
