import { trustedWrite } from '../../user-auth/src/write-origin.ts'
import { addressAllowed, connectionScope } from './connection-network.ts'
import { readJson, writeJson, type ApiRequest } from './http-runtime.ts'
import { taskSources, TaskSourceError } from './task-sources.ts'

const prefix = '/lumo/api/task-sources'

function ownerRequest({ config, identity, req, pathname }: ApiRequest): boolean {
  if (config.deploymentMode !== 'local' || identity.realm !== config.realm || identity.userId !== config.userId) return false
  if (!req.socket?.remoteAddress || !addressAllowed(req.socket.remoteAddress, 'loopback')) return false
  const { host, origin, 'sec-fetch-site': site } = req.headers
  if (!host || /[\\/?#@\s,]/u.test(host) || (site && site !== 'same-origin')) return false
  const secure = 'encrypted' in req.socket && req.socket.encrypted === true
  try {
    const local = new URL((secure ? 'https://' : 'http://') + host)
    return connectionScope(local) === 'loopback' && (!origin || origin === local.origin) && trustedWrite(req, pathname, undefined, secure)
  } catch { return false }
}

export async function handleTaskSources(ctx: ApiRequest, create = taskSources): Promise<boolean> {
  const { pathname, req, res } = ctx
  if (pathname !== prefix && !pathname.startsWith(prefix + '/')) return false
  const send = (status: number, data: unknown) => { writeJson(res, status, data); return true }
  if (!ownerRequest(ctx)) return send(403, { error: '仅本地工作台可访问项目与任务来源。' })
  if (req.url?.includes('?')) return send(400, { error: '此接口不接受查询参数。' })
  const { sources, read } = create()
  if (pathname === prefix) return req.method === 'GET' ? send(200, { sources }) : send(405, { error: 'method_not_allowed' })
  const source = sources.find(s => pathname === prefix + '/' + s.id + '/read')
  if (!source) return send(404, { error: '未知的任务来源。' })
  if (req.method !== 'POST') return send(405, { error: 'method_not_allowed' })
  try {
    if (Object.keys(await readJson(req, 256, true)).length) throw new Error()
  } catch { return send(400, { error: '此接口不接受自定义读取参数。' }) }
  if (!source.configured) return send(409, { error: source.setup })
  const controller = new AbortController()
  const cancel = () => controller.abort()
  res.once('close', cancel)
  try {
    const result = await read(source.id, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]))
    return send(200, result)
  } catch (error) {
    return send(502, { error: error instanceof TaskSourceError ? error.message : '读取失败，请检查来源配置、网络和访问权限。' })
  } finally {
    res.off('close', cancel)
    cancel()
  }
}
