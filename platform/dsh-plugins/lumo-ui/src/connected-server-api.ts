import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RequestIdentity } from './identity.ts'
import { ConnectedServers, ConnectionError } from './connected-servers.ts'
import { ConnectedProjects } from './connected-projects.ts'
import type { ConnectedRunners } from './connected-runners.ts'

export const CONNECTED_PREFIX = '/lumo/api/connected-servers'
interface Dependencies { servers?: ConnectedServers | undefined; projects?: ConnectedProjects | undefined; runners?: ConnectedRunners | undefined; readJson(req: IncomingMessage): Promise<Record<string, unknown>>; readBody(req: IncomingMessage, maxBytes?: number): Promise<Buffer>; engines?: () => Array<{ id: string; available: boolean }> }
const respond = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)) }
export async function connectedServerRoute(req: IncomingMessage, res: ServerResponse, identity: RequestIdentity, deps: Dependencies): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://local'), path = url.pathname
  if (path !== CONNECTED_PREFIX && !path.startsWith(`${CONNECTED_PREFIX}/`)) return false
  if (!deps.servers || !deps.projects) { respond(res, 501, { error: '服务器协作连接只在本机工作台启用' }); return true }
  // A cross-origin web page must not create a relay or send credentials to it.
  if (req.headers['sec-fetch-site'] === 'cross-site' || (req.method !== 'GET' && req.headers['x-lumo-connection-request'] !== '1')) { respond(res, 403, { error: '连接请求来源无效' }); return true }
  try {
    if (path === CONNECTED_PREFIX && req.method === 'GET') { respond(res, 200, { connections: deps.servers.list(identity) }); return true }
    if (path === `${CONNECTED_PREFIX}/challenge` && req.method === 'POST') { respond(res, 200, await deps.servers.challenge(identity, await deps.readJson(req))); return true }
    if (path === `${CONNECTED_PREFIX}/login` && req.method === 'POST') { respond(res, 200, await deps.servers.login(identity, await deps.readJson(req))); return true }
    const match = path.match(/^\/lumo\/api\/connected-servers\/([a-f0-9]{64})(?:\/(.*))?$/u)
    if (!match) { respond(res, 404, { error: '连接接口不存在' }); return true }
    const id = match[1]!, action = match[2] ?? ''
    if (action === '' && req.method === 'GET') { respond(res, 200, await deps.servers.verify(identity, id)); return true }
    if (action === 'logout' && req.method === 'POST') { await deps.runners?.disable(identity, id); await deps.servers.logout(identity, id); respond(res, 200, { authenticated: false }); return true }
    if (action === 'runner/executions' && req.method === 'GET') {
      if (!deps.runners) throw new ConnectionError(503, '本机受管引擎未装配')
      respond(res, 200, await deps.runners.execution(identity, id, url.searchParams.get('task_id') ?? '', url.searchParams.get('run_id') ?? '')); return true
    }
    if (action === 'runner/executions/answer' && req.method === 'POST') {
      if (!deps.runners) throw new ConnectionError(503, '本机受管引擎未装配')
      respond(res, 200, await deps.runners.answer(identity, id, await deps.readJson(req))); return true
    }
    if (action === 'runner') {
      await deps.servers.verify(identity, id)
      if (!deps.runners) throw new ConnectionError(503, '本机受管引擎未装配')
      if (req.method === 'POST') {
        const body = await deps.readJson(req)
        if (body.enabled === true) await deps.runners.enable(identity, id)
        else if (body.enabled === false) await deps.runners.disable(identity, id)
        else throw new ConnectionError(422, '请选择开启或停止接单')
      } else if (req.method !== 'GET') throw new ConnectionError(405, '运行器操作不支持此方法')
      respond(res, 200, deps.runners.status(identity, id)); return true
    }
    if (action === 'bindings' && req.method === 'GET') { await deps.servers.verify(identity, id); respond(res, 200, { bindings: deps.projects.list(identity, id) }); return true }
    if (action === 'bindings' && req.method === 'POST') {
      const body = await deps.readJson(req)
      if (!deps.engines?.().some(e => e.id === body.engineId && e.available)) throw new ConnectionError(422, '请先在本项目的 CLI 管理中安装可用开发工具')
      respond(res, 200, await deps.projects.bind(identity, id, body)); return true
    }
    if (/^bindings\/[a-f0-9]{64}$/u.test(action) && req.method === 'DELETE') {
      if (!deps.projects.list(identity, id).some(row => row.id === action.slice('bindings/'.length))) throw new ConnectionError(404, '项目绑定不存在')
      deps.projects.remove(identity, action.slice('bindings/'.length)); respond(res, 200, { removed: true }); return true
    }
    if (action.startsWith('api/')) {
      const headers: Record<string, string> = {}
      for (const name of ['idempotency-key', 'content-type', 'x-lumo-file-name']) { const value = req.headers[name]; if (typeof value === 'string') headers[name] = value }
      const result = await deps.servers.forward(identity, id, `/lumo/api/${action.slice(4)}${url.search}`, req.method, ['GET', 'HEAD'].includes(req.method ?? 'GET') ? undefined : await deps.readBody(req, 4 << 20), headers)
      res.writeHead(result.status, { 'content-type': result.contentType, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox", 'referrer-policy': 'no-referrer' }); res.end(result.body); return true
    }
    respond(res, 405, { error: '连接操作不支持此方法' })
  } catch (error) { respond(res, error instanceof ConnectionError ? error.status : 502, { error: error instanceof ConnectionError ? error.message : '服务器协作请求失败，请检查连接和项目状态' }) }
  return true
}
