import { fetch } from 'undici'
import { connectionDispatcher, connectionScope } from './connection-network.ts'
import { responseJSON, TaskSourceError, type TaskSourceField } from './task-source-core.ts'

export interface SourceAction {
  id: string
  label: string
  target: string
  fields: TaskSourceField[]
  setup?: string
  validate?: (input: Record<string, string>) => void
  run?: ((input: Record<string, string>, signal: AbortSignal) => Promise<string>) | undefined
}

// Only the installed adapters choose headers, HTTP verbs, request paths and body
// structure. A browser supplies declared form values, never a raw HTTP request.
export async function actionRequest(url: string, headers: Record<string, string>, signal: AbortSignal,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH', body?: unknown, contentType = 'application/json'): Promise<unknown> {
  signal.throwIfAborted()
  const site = new URL(url)
  if (site.protocol !== 'https:' || site.username || site.password || site.hash || connectionScope(site, site.origin) !== 'private') {
    throw new TaskSourceError('操作目标地址无效。')
  }
  const response = await fetch(url, {
    method, signal, dispatcher: connectionDispatcher('private'), redirect: 'error',
    headers: { Accept: 'application/json', ...headers, ...(body === undefined ? {} : { 'Content-Type': contentType }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  if (!response.ok) {
    await response.body?.cancel()
    if ([401, 403].includes(response.status)) throw new TaskSourceError('上游拒绝访问，请核对令牌权限和目标范围。')
    if (response.status === 409) throw new TaskSourceError('目标状态冲突，请重新读取后核对。')
    throw new TaskSourceError('上游返回 HTTP ' + response.status + '，请核对目标状态。')
  }
  return responseJSON(response)
}

export function actionInput(action: SourceAction, raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).some(key => !action.fields.some(f => f.key === key))) {
    throw new TaskSourceError('操作参数未声明或格式不正确。')
  }
  const input: Record<string, string> = {}
  for (const field of action.fields) {
    const value = (raw as Record<string, unknown>)[field.key]
    if (value === undefined && !field.required) continue
    if (typeof value !== 'string' || !value.trim() || value.length > 4096 ||
        /[\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value) ||
        field.options && !field.options.includes(value.trim())) {
      throw new TaskSourceError('请检查「' + field.label + '」的内容。')
    }
    input[field.key] = value.trim()
  }
  action.validate?.(input)
  return input
}
