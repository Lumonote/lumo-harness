import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RequestIdentity } from './identity.ts'

export interface AutomationManagementService {
  realm: string; userId: string; projectId: string
  list(): Promise<unknown>; get(id: string): Promise<unknown>; manage(id: string, value: unknown): Promise<unknown>
}

/** Same-origin authenticated projection of the runtime service. Identity is
 * supplied by resolveRequestIdentity; no browser-selected service URL or token. */
export async function handleAutomationManagementRoute(req: IncomingMessage, res: ServerResponse, identity: RequestIdentity, service?: AutomationManagementService): Promise<boolean> {
  const pathname = new URL(req.url ?? '/', 'http://lumo.local').pathname
  const prefix = '/lumo/api/automation-bindings'
  if (pathname !== prefix && !pathname.startsWith(prefix + '/')) return false
  const write = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
  if (!service) { write(503, { error: '自动化管理服务尚未配置；请先绑定受授权的持久任务。' }); return true }
  if (identity.realm !== service.realm || identity.userId !== service.userId || identity.projectId !== service.projectId) { write(403, { error: '无权管理此项目的自动化绑定' }); return true }
  try {
    if (pathname === prefix && req.method === 'GET') { write(200, await service.list()); return true }
    if (pathname === prefix) { write(405, { error: '请从已配置绑定创建后继' }); return true }
    const id = decodeURIComponent(pathname.slice(prefix.length + 1))
    if (!/^[A-Za-z0-9._:@/-]{1,200}$/u.test(id)) { write(400, { error: '绑定 ID 无效' }); return true }
    if (req.method === 'GET') { write(200, await service.get(id)); return true }
    if (req.method !== 'POST') { write(405, { error: '不支持此操作' }); return true }
    if (!String(req.headers['content-type']).toLowerCase().startsWith('application/json') || req.headers['sec-fetch-site'] === 'cross-site') { write(403, { error: '仅接受同源 JSON 管理操作' }); return true }
    const chunks: Buffer[] = []; let bytes = 0
    for await (const chunk of req) { bytes += Buffer.byteLength(chunk); if (bytes > 16_000) { write(413, { error: '管理请求过大' }); return true }; chunks.push(Buffer.from(chunk)) }
    write(200, await service.manage(id, JSON.parse(Buffer.concat(chunks).toString('utf8'))))
  } catch (error) { write(409, { error: error instanceof Error ? error.message : '管理操作未完成，请刷新核对' }) }
  return true
}
