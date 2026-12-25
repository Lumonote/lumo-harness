import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Config } from './index.ts'
import type { RequestIdentity } from './identity.ts'
import type { UpstreamResult } from './upstream-result.ts'
import { collaborationThreads, type AgentThreadReader, type FleetControl } from './collaboration-threads.ts'
import { parseAttention, validCursor, validRef, validTime } from './thread-attention.ts'

type Scope = { projectId: string; realm: string; userId: string }
type Target = Scope & { id: string; taskId: string }
export interface ThreadAttentionReader {
  threadCommandAttention?(query: Scope & { after?: string }): Promise<unknown>
  reconcileThreadCommand?(target: Target): Promise<unknown>
  reauthorizeScheduled?(target: Target & { expectedExpiry: string; signal: AbortSignal }): Promise<void>
}
interface Dependencies {
  config: Config
  identity: RequestIdentity
  agentThreads?: (AgentThreadReader & ThreadAttentionReader) | undefined
  upstream(config: Config, identity: RequestIdentity, service: 'governance' | 'session-control', path: string, req: IncomingMessage): Promise<UpstreamResult>
  writeJson(res: ServerResponse, status: number, value: unknown): void
  writeUpstream(res: ServerResponse, result: UpstreamResult): void
  requireClusterReady(config: Config, res: ServerResponse): boolean
  readBody(req: IncomingMessage, limit: number): Promise<Buffer>
}

export async function threadReadRoute(req: IncomingMessage, res: ServerResponse, pathname: string, deps: Dependencies) {
  const { config, identity, agentThreads, upstream, writeJson, writeUpstream, requireClusterReady } = deps
  const fleet = req.method === 'GET' && pathname === '/lumo/api/collaboration/threads'
  const match = /^\/lumo\/api\/projects\/([^/]+)\/thread-commands$/u.exec(pathname)
  if (!fleet && !match) return false
  if (!requireClusterReady(config, res)) return true
  if (fleet) {
    await listFleet(req, res, deps)
    return true
  }
  const send = (status: number, body: unknown) => { writeJson(res,status,body); return true }
  const bad = () => send(400, {error:'无效的线程核查请求'})
  const denied = () => send(403, {error:'请重新核对当前账号、项目和任务权限。'})
  const unavailable = () => send(503, {error:'当前节点未提供分布式线程核查，或暂时无法连接协作服务。'})
  const projectId = match?.[1]
  if (!validRef(projectId)) return bad()
  if (req.method !== 'GET' && req.method !== 'POST') return send(405,{error:'method_not_allowed'})
  const search = new URL(req.url ?? '/', 'http://lumo.local').searchParams
  if ([...search.keys()].some(key => key !== 'after') || search.getAll('after').length > 1 || (req.method === 'POST' && search.size)) return bad()
  const after = search.get('after') ?? ''
  if (!validCursor(after)) return bad()
  const scope = { realm: identity.realm, userId: identity.userId, projectId }
  const plans = await upstream(config, identity, 'governance', '/v1/projects/'+projectId+'/plans?offset=0', req)
  if (!plans.ok) { writeUpstream(res,plans); return true }
  const project = plans.data as Record<string,unknown>
  if (project?.realm !== scope.realm || project.user !== scope.userId || project.project !== projectId
    || !['viewer','editor','owner'].includes(String(project.role))) return denied()
  const access = async (taskId: string) => {
    const answer = await upstream(config, identity, 'governance', '/v1/delegations/'+taskId, req)
    if (answer.status === 403 || answer.status === 404) return undefined
    if (!answer.ok) throw Error('task lookup unavailable')
    const task = answer.data as Record<string,unknown>
    if (task?.id !== taskId || task.project_id !== projectId || task.realm !== scope.realm) throw Error('task scope mismatch')
    return task.access
  }
  try {
    if (req.method === 'GET') {
      if (!agentThreads?.threadCommandAttention) return unavailable()
      const page = parseAttention(await agentThreads.threadCommandAttention({...scope,...after ? {after} : {}}),projectId)
      if (after && page.next_cursor === after) return unavailable()
      const ids = [...new Set(page.items.map(row => row.task_id))]
      const permissions = new Map<string,unknown>()
      for (let i=0;i<ids.length;i+=4) {
        await Promise.all(ids.slice(i,i+4).map(async id => permissions.set(id,await access(id))))
      }
      const items = page.items.flatMap(row => {
        const role = permissions.get(row.task_id)
        if (role !== 'contributor' && role !== 'viewer') return []
        return [{...row, editable:role === 'contributor' && project.role !== 'viewer'}]
      })
      return send(200,{...scope,items,next_cursor:page.next_cursor})
    }
    if (project.role === 'viewer') return denied()
    let body: Record<string,unknown>
    try { body = JSON.parse((await deps.readBody(req,4096)).toString('utf8')) } catch { return bad() }
    if (!body || !validRef(body.id) || !validRef(body.taskId) || !['reconcile','reauthorize'].includes(String(body.action))
      || Object.keys(body).some(k=>!['action','id','taskId','expectedRealm','expectedUser','expectedExpiry'].includes(k))) return bad()
    if (body.expectedRealm !== scope.realm || body.expectedUser !== scope.userId || await access(body.taskId) !== 'contributor') return denied()
    const target = {...scope,id:body.id,taskId:body.taskId}
    if (body.action === 'reauthorize') {
      if (!validTime(body.expectedExpiry)) return bad()
      if (!agentThreads?.reauthorizeScheduled) return unavailable()
      await agentThreads.reauthorizeScheduled({...target,expectedExpiry:body.expectedExpiry,signal:AbortSignal.timeout(15000)})
    } else {
      if (body.action !== 'reconcile' || 'expectedExpiry' in body) return bad()
      if (!agentThreads?.reconcileThreadCommand) return unavailable()
      const receipt = await agentThreads.reconcileThreadCommand(target) as { id?: unknown; state?: unknown } | undefined
      if (receipt?.id !== target.id || (receipt.state !== 'completed' && receipt.state !== 'failed')) {
        return send(409, {error:'尚未核实这个命令的最终回执，请刷新后核对现场。'})
      }
    }
    return send(200,{...scope,id:target.id,action:body.action})
  } catch (e) {
    if (e instanceof Error && e.message === 'Thread command access denied') return denied()
    if (e instanceof Error && e.message === 'Thread command authorization changed') return send(409,{error:'当前授权或命令已变化，请刷新后核对。'})
    return unavailable()
  }
}

async function listFleet(req: IncomingMessage,res: ServerResponse,deps: Dependencies) {
  const { config, identity, agentThreads, upstream, writeJson, writeUpstream } = deps
  const page = new URL(req.url ?? '/', 'http://lumo.local').searchParams
  const cursor = page.get('task_cursor') ?? ''
  const threadAfter = page.get('thread_after') ?? ''
  if (cursor.length > 4096 || threadAfter.length > 200 || /[\u0000-\u001f]/u.test(threadAfter)) {
    writeJson(res, 400, { error: 'invalid fleet cursor' }); return
  }
  const query = new URLSearchParams({ limit: '200', cursor })
  const tasks = await upstream(config, identity, 'governance', `/v1/delegations?${query}`, req)
  if (!tasks.ok) { writeUpstream(res, tasks); return }
  try {
    const result = await collaborationThreads({
      realm: identity.realm, tasks: tasks.data, threadAfter,
      ...agentThreads === undefined ? {} : { registry: agentThreads },
      ...!config.sessionControlUrl ? {} : { controls: async (refs: string[]) => {
        const query = new URLSearchParams()
        for (const ref of refs) query.append('session_ref', ref)
        const response = await upstream(config, identity, 'session-control', `/v1/session-controls?${query}`, req)
        if (!response.ok) throw new Error('会话控制态读取失败')
        return response.data as { realm: string; controls: FleetControl[] }
      } },
    })
    writeJson(res, 200, result)
  } catch (error) {
    writeJson(res, 502, { error: 'thread_fleet_read_failed', detail: error instanceof Error ? error.message : '线程读取失败' })
  }
}
