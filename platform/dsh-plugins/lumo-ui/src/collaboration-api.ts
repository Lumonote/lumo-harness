import type { IncomingMessage, ServerResponse } from 'node:http'

interface Dependencies {
  forward(path: string, method: string, body?: Buffer): Promise<void>
  readBody(req: IncomingMessage, maxBytes?: number): Promise<Buffer>
  reject(status: number, message: string): void
}
/** Governance remains the authority for project membership, task visibility, review and knowledge grants. */
export async function collaborationRoute(req: IncomingMessage, _res: ServerResponse, deps: Dependencies): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://local')
  const links = url.pathname === '/lumo/api/collaboration/links'
  const memories = /^\/lumo\/api\/projects\/[A-Za-z0-9_.:-]{1,160}\/memories(?:\/[A-Za-z0-9_.:-]{1,160}\/(?:publish|withdraw))?$/u.test(url.pathname)
  const plans = /^\/lumo\/api\/projects\/[A-Za-z0-9_.:-]{1,160}\/plans$/u.test(url.pathname)
  if (!links && !memories && !plans) return false
  if (req.method !== 'GET' && req.method !== 'POST') { deps.reject(405, 'method not allowed'); return true }
  const params = new URLSearchParams()
  for (const key of plans ? ['id', 'room', 'offset', 'defaults', 'events', 'after', 'before', 'known', 'manager', 'delivery'] : links ? ['conversation_kind', 'conversation_id', 'role_id', 'project_id', 'limit', 'cursor'] : ['state', 'q', 'space_id', 'limit', 'cursor']) {
    for (const value of url.searchParams.getAll(key)) params.append(key, value)
  }
  let body: Buffer | undefined
  if (req.method === 'POST') {
    try { body = await deps.readBody(req, 256 << 10) } catch { deps.reject(413, '协作内容超过大小限制'); return true }
  }
  await deps.forward(url.pathname.replace('/lumo/api/', '/v1/') + (params.size ? `?${params}` : ''), req.method, body)
  return true
}
