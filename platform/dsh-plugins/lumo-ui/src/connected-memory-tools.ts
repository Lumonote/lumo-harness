import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, sep, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { AcpEngines } from '../../acp-engines/src/embed.ts'
import { registerDualPlugin, type DualHost, type HandlerContext, type ToolHandler } from '../../dual-plugins/src/index.ts'
import type { ConnectedServers } from './connected-servers.ts'
import type { ConnectedProjects } from './connected-projects.ts'
import type { RequestIdentity } from './identity.ts'
import { connectedTaskProjectScope } from './connected-task-scope.ts'

const properties = { connection_id: { type: 'string', minLength: 64, maxLength: 64 }, project_id: { type: 'string', minLength: 1, maxLength: 160 } }
export function connectedMemoryHandlers(deps: { servers: ConnectedServers; projects: ConnectedProjects; engines: AcpEngines; identity: RequestIdentity }): Record<string, ToolHandler> {
  const authority = async (args: Record<string, unknown>, context: HandlerContext) => {
    const caller = context.caller
    context.signal.throwIfAborted()
    if (caller.realm !== deps.identity.realm || caller.userId !== deps.identity.userId || !caller.sessionRef || typeof args.connection_id !== 'string' || typeof args.project_id !== 'string') throw Error('记忆访问需要当前已验证的开发会话')
    const session = deps.engines.host.get(caller.sessionRef, { realm: caller.realm, userId: caller.userId, ...(caller.projectId ? { projectId: caller.projectId } : {}) })
    if (!session) throw Error('开发会话不存在')
    const binding = deps.projects.list(deps.identity, args.connection_id).find(b => b.projectId === args.project_id)
    if (!binding?.enabled) throw Error('此服务器项目尚未授权本机工具')
    const root = realpathSync(binding.workspaceRoot), cwd = realpathSync(session.cwd)
    let inTask = false
    if (cwd !== root && caller.projectId === connectedTaskProjectScope(args.connection_id, binding.projectId)) {
      const taskRoot = realpathSync(join(binding.snapshot.commonDir, 'lumo-workflows')), taskRelative = relative(taskRoot, cwd)
      inTask = taskRelative !== '' && taskRelative !== '..' && !taskRelative.startsWith(`..${sep}`) && !isAbsolute(taskRelative)
    }
    if (cwd !== root && !inTask) throw Error('会话工作区与服务器项目绑定不匹配')
    const principal = await deps.projects.authorize(deps.identity, args.connection_id, args.project_id)
    if (principal.realm !== binding.realm || principal.userId !== binding.userId) throw Error('服务器项目身份已变化')
    context.signal.throwIfAborted()
    const current = deps.projects.list(deps.identity, args.connection_id).find(row => row.projectId === args.project_id)
    const currentSession = deps.engines.host.get(caller.sessionRef, { realm: caller.realm, userId: caller.userId, ...(caller.projectId ? { projectId: caller.projectId } : {}) })
    if (!current?.enabled || !isDeepStrictEqual(current, binding) || !currentSession || realpathSync(currentSession.cwd) !== cwd) throw Error('本机项目绑定或开发会话已撤销或变化')
    return { id: args.connection_id, project: args.project_id, binding }
  }
  const response = async (id: string, path: string, context: HandlerContext, body?: unknown) => {
    const result = await deps.servers.forward(deps.identity, id, path, body === undefined ? 'GET' : 'POST', body === undefined ? undefined : Buffer.from(JSON.stringify(body)))
    context.signal.throwIfAborted()
    if (result.status < 200 || result.status >= 300) throw Error(`服务器记忆操作被拒绝 (${result.status})`)
    return JSON.parse(result.body.toString()) as unknown
  }
  return {
    project_collaboration_context: async (_args, context) => {
      const caller = context.caller
      if (caller.realm !== deps.identity.realm || caller.userId !== deps.identity.userId || !caller.sessionRef) throw Error('协作上下文需要当前开发会话')
      const bindings = deps.projects.list(deps.identity).filter(binding => binding.enabled)
      const projects: unknown[] = []
      for (const binding of bindings) {
        context.signal.throwIfAborted()
        try {
          await authority({ connection_id: binding.connectionId, project_id: binding.projectId }, context)
          projects.push({ connection_id: binding.connectionId, realm: binding.realm, project_id: binding.projectId, name: binding.projectName, repository: binding.repository, base_commit: binding.revision, engine: binding.engineId,
            memory: { read: 'project_memory_query', propose: 'project_memory_propose', publication: 'requires independent authorized review' } })
        } catch (error) { if (context.signal.aborted) throw error /* Unavailable or unauthorized bindings never become model context. */ }
      }
      return { projects }
    },
    project_memory_query: async (args, context) => {
      const { id, project, binding } = await authority(args, context)
      const params = new URLSearchParams({ state: 'published', limit: '20' })
      if (typeof args.query === 'string') params.set('q', args.query)
      if (typeof args.cursor === 'string' && args.cursor) params.set('cursor', args.cursor)
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      const search = new URLSearchParams({ q: query, limit: '20' })
      if (typeof args.task_id === 'string') search.set('task_id', args.task_id)
      const result = await response(id, `/lumo/api/projects/${encodeURIComponent(project)}/memories${query ? `/search?${search}` : `?${params}`}`, context)
      const current = await authority(args, context)
      if (JSON.stringify(current.binding) !== JSON.stringify(binding)) throw Error('本机项目绑定已变化')
      return result
    },
    project_memory_propose: async (args, context) => {
      const { id, project } = await authority(args, context)
      const body = Object.fromEntries(['request_key', 'task_id', 'run_id', 'artifact_id', 'space_id', 'title', 'text', 'expires_at', 'supersedes_id'].filter(field => typeof args[field] === 'string').map(field => [field, args[field]]))
      if (typeof body.request_key === 'string') {
        const suppliedKey = body.request_key.trim()
        if (!suppliedKey || Buffer.byteLength(suppliedKey) > 200) throw Error('候选请求键必须为 1–200 UTF-8 字节')
        body.request_key = suppliedKey
      }
      // The same candidate after a lost response keeps its server idempotency
      // key; model-provided identities or publication state never enter it.
      const requestKey = body.request_key ?? `tool-memory:${createHash('sha256').update(JSON.stringify([id, project, body])).digest('hex')}`
      return response(id, `/lumo/api/projects/${encodeURIComponent(project)}/memories`, context, { ...body, request_key: requestKey })
    },
  }
}

/** One gateway and session-bound MCP channel for Claude, Codex, Trae and other managed engines. */
export function installConnectedMemoryTools(ctx: Context, host: DualHost | undefined, deps: Parameters<typeof connectedMemoryHandlers>[0]) {
  if (!host?.mcp) return
  const tools = ctx.get('tools') as Parameters<typeof registerDualPlugin>[0]
  const off = registerDualPlugin(tools, { manifestVersion: 1, id: 'project-memory', title: '项目协作记忆', pages: [], tools: [
    { name: 'project_collaboration_context', description: '读取当前开发会话已经绑定且仍获授权的服务器项目、仓库版本与共享记忆入口。其他账号和无关工作区不会返回。', parameters: { type: 'object', properties: {}, additionalProperties: false }, action: 'knowledge:query', risk: 'low', approval: 'never', channels: ['acp'] },
    { name: 'project_memory_query', description: '按当前服务器账号、项目和知识空间授权检索已审核项目记忆；返回来源任务、运行、产物和版本。每次读取重新校验权限。',
      parameters: { type: 'object', properties: { ...properties, query: { type: 'string', maxLength: 500 }, task_id: { type: 'string', maxLength: 160 }, cursor: { type: 'string', maxLength: 4096, description: '无查询词的列表游标；混合检索明确返回扫描截断状态。' } }, required: ['connection_id', 'project_id'], additionalProperties: false }, action: 'knowledge:query', risk: 'low', approval: 'never', channels: ['acp'] },
    { name: 'project_memory_propose', description: '将已完成任务的产物整理为项目记忆候选；保留任务和运行证据，须由有权限的人独立审核后发布。',
      parameters: { type: 'object', properties: { ...properties, request_key: { type: 'string', maxLength: 200, description: '可选的候选草稿键；响应未知时沿用同一键，重新核查后创建新候选时才换键。省略时按连接与候选正文稳定生成。' }, task_id: { type: 'string', maxLength: 160 }, run_id: { type: 'string', maxLength: 160 }, artifact_id: { type: 'string', maxLength: 160 }, space_id: { type: 'string', maxLength: 200 }, title: { type: 'string', maxLength: 240 }, text: { type: 'string', maxLength: 16384 }, expires_at: { type: 'string', maxLength: 60 }, supersedes_id: { type: 'string', maxLength: 160 } }, required: ['connection_id', 'project_id', 'task_id', 'run_id', 'space_id', 'title', 'text'], additionalProperties: false }, action: 'knowledge:write', risk: 'medium', approval: 'always', channels: ['acp'] },
  ] }, connectedMemoryHandlers(deps))
  ctx.effect(() => off, 'lumo: connected project memory')
}
