import { trustedWrite } from '../../user-auth/src/write-origin.ts'
import { addressAllowed, connectionScope } from './connection-network.ts'
import { readJson, writeJson, type ApiRequest } from './http-runtime.ts'
import { sourceProfiles, type SourceProfile, type TaskSourceCredentials } from './task-source-profiles.ts'
import { AuditUnavailable, OperationError, type SourceOperations, type SourceTrace } from './task-source-operations.ts'
import { handleSourceAction } from './task-action-routes.ts'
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


type Create = (profiles: SourceProfile[], editable: boolean, roles: readonly string[]) => ReturnType<typeof taskSources>
const catalog: Create = (profiles, editable, roles) => taskSources(process.env, undefined, profiles, editable, roles)

export async function handleTaskSources(ctx: ApiRequest, create: Create = catalog, credentials?: TaskSourceCredentials, operations?: SourceOperations): Promise<boolean> {
  const { pathname, res, identity } = ctx
  if (pathname !== prefix && !pathname.startsWith(prefix + '/')) return false
  const send = (status: number, error: string) => { writeJson(res, status, { error }); return true }
  const allowed = ownerRequest(ctx)
  if (!operations) return allowed ? send(503, new AuditUnavailable().message) : send(403, '仅本地工作台可访问项目与任务来源。')
  const trace = operations.trace(identity, 'invoke')
  try {
    if (!allowed) throw new OperationError(403, '仅本地工作台可访问项目与任务来源。', 'forbidden')
    return await dispatch(ctx, create, credentials, operations, trace)
  } catch (error) {
    if (error instanceof AuditUnavailable) return send(503, error.message)
    const status = error instanceof OperationError ? error.status : error instanceof TaskSourceError ? 400 : 503
    const code = error instanceof OperationError ? error.code : status === 400 ? 'invalid' : 'unavailable'
    try {
      trace.log(status < 500 ? 'denied' : trace.details.operation === 'execute' ? 'unknown' : 'failed', code)
    } catch { return send(503, new AuditUnavailable().message) }
    return send(status, error instanceof TaskSourceError ? error.message : '本机来源配置不可用，请检查凭据服务或存储。')
  }
}

async function dispatch(ctx: ApiRequest, create: Create, credentials: TaskSourceCredentials | undefined, operations: SourceOperations, trace: SourceTrace) {
  const { pathname, req, res, identity } = ctx
  const send = (data: unknown) => { trace.log('succeeded'); writeJson(res, 200, data); return true }
  const method = (name: string) => {
    if (req.method !== name) throw new OperationError(405, 'method_not_allowed', 'method')
  }
  if (req.url?.includes('?')) throw new TaskSourceError('此接口不接受查询参数。')
  const store = credentials ? sourceProfiles(credentials, identity) : undefined
  const roles = identity.roles ?? []
  const load = async () => create(await store?.list() ?? [], Boolean(store), roles)
  const route = pathname.slice(prefix.length)
  if (route === '/audit') {
    trace.details.operation = 'audit'
    method('GET')
    try { return send({ entries: operations.audit.list(identity, 200) }) }
    catch { throw new AuditUnavailable() }
  }
  if (route === '/profiles' || route.startsWith('/profiles/')) {
    const saving = route === '/profiles'
    trace.details.operation = saving ? 'save' : 'remove'
    if (!store) throw new Error('profiles unavailable')
    method(saving ? 'POST' : 'DELETE')
    const input = saving ? await readJson(req, 16 * 1024).catch(() => undefined) : undefined
    if (saving && !input) throw new TaskSourceError('配置格式或大小无效。')
    const id = input ? input['id'] : route.slice('/profiles/'.length)
    if (typeof id === 'string' && /^instance-[a-f0-9-]{36}$/u.test(id)) trace.details.instance = id
    trace.log('requested')
    if (input) {
      const sources = create([], false, roles).sources
      const saved = await store.save(input, sources.map(s => s.label))
      trace.details.instance = saved
      trace.details.provider = String(input['provider'])
      operations.invalidate(identity, saved)
      return send({ id: saved })
    }
    await store.remove(String(id))
    operations.invalidate(identity, String(id))
    return send({ ok: true })
  }
  const action = route.match(/^\/([a-z0-9-]+)\/(prepare|execute|cancel)$/u)
  const chat = route.match(/^\/chat\/(pending|answer)$/u)
  if (action || chat) {
    const stage = action?.[2] ?? chat![1]!
    trace.details.operation = chat ? 'approval' : stage
    if (chat) trace.details.channel = 'chat'
    method('POST')
    return handleSourceAction(ctx, action?.[1] ?? '', stage, load, operations, trace)
  }
  trace.details.operation = route ? 'read' : 'catalog'
  const { sources, read, timeoutMs } = await load()
  if (!route) {
    method('GET')
    return send({ version: 1, sources })
  }
  const source = sources.find(s => route === '/' + s.id + '/read')
  if (!source) throw new OperationError(404, '未知的任务来源。', 'not_found')
  Object.assign(trace.details, { instance: source.id, provider: source.provider })
  method('POST')
  const body = await readJson(req, 256, true).catch(() => undefined)
  if (!body || Object.keys(body).some(k => k !== 'capability')) throw new TaskSourceError('读取时只允许指定能力。')
  const requested = body['capability']
  const capability = source.capabilities.find(item => requested === undefined ? item.configured : item.id === requested)
  if (requested !== undefined && !capability) throw new TaskSourceError('未知的读取能力。')
  if (capability) trace.details.action = capability.id
  if (!capability?.configured) throw new OperationError(409, capability?.setup ?? source.setup, 'unavailable')
  trace.log('requested')
  const controller = new AbortController()
  const cancel = () => controller.abort()
  res.once('close', cancel)
  const timeout = AbortSignal.timeout(timeoutMs(source.id))
  try {
    const result = await read(source.id, AbortSignal.any([controller.signal, timeout]), capability.id)
    return send(result)
  } catch (error) {
    if (error instanceof AuditUnavailable) throw error
    if (timeout.aborted) throw new OperationError(504, '读取超时，请检查服务地址和网络。', 'timeout')
    throw new OperationError(502, error instanceof TaskSourceError ? error.message : '读取失败，请检查来源配置、网络和访问权限。', 'upstream')
  } finally {
    res.off('close', cancel)
    cancel()
  }
}
