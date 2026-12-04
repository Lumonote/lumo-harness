import { createHash, randomUUID } from 'node:crypto'
import { chmod, link, lstat, mkdir, open, readFile, unlink } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { ProjectWorktrees, type ProjectWorktree } from '../../acp-engines/src/project-worktrees.ts'
import { runRoleTurn, type RoomEngine } from '../../acp-engines/src/role-room-turn.ts'
import { loadProjectRules, projectRulesPrompt } from '../../acp-engines/src/project-practice-rules.ts'
import { promptContext, type AgentSkills } from '../../acp-engines/src/prompt-context.ts'
import { projectFileBlocks } from '../../acp-engines/src/project-files.ts'
import type { EngineHost } from '../../acp-engines/src/engine-host.ts'
import type { SessionAskBroker } from '../../acp-engines/src/permission-asks.ts'
import type { ConversationAsks } from '../../acp-engines/src/routes.ts'
import { connectedTaskProjectScope } from './connected-task-scope.ts'
import { uploadConnectedTaskEvidence } from './connected-task-evidence.ts'
import type { TaskExecutionResult } from '../../../shared/seam-contracts/tasks.ts'
import type { RequestIdentity } from './identity.ts'
import type { ConnectedProjects, ConnectedProject } from './connected-projects.ts'
import type { ConnectedServers } from './connected-servers.ts'

export interface ConnectedTaskEnvelope {
  task_id: string; run_id: string; attempt: number; worker_id: string; project_id: string
  title: string; intent: string; intent_contract?: unknown; deadline_ms: number; session_ref: string
}
interface Request { type: 'execute_task'; command_id: string; task: ConnectedTaskEnvelope }
export type ConnectedTaskResponse = Pick<TaskExecutionResult, 'state' | 'summary' | 'output'>
export interface ConnectedTaskRunnerOptions {
  socketPath: string; connectionId: string; identity: RequestIdentity; stateDir: string
  servers: Pick<ConnectedServers, 'verify' | 'forward'>; projects: Pick<ConnectedProjects, 'resolve'>
  engines: { host: RoomEngine & Partial<Pick<EngineHost, 'history'>>; skills?: AgentSkills | undefined; asks?: SessionAskBroker }; worktrees?: ProjectWorktrees
  conversationAsks?: ConversationAsks | undefined
  authorityCheckIntervalMs?: number
}
interface StartRecord { version: 1; task: ConnectedTaskEnvelope; binding: ConnectedProject }
interface Active { task: ConnectedTaskEnvelope; controller: AbortController; promise: Promise<ConnectedTaskResponse> }
const MAX_RUN_MS = 30 * 60_000, MAX_REQUEST_BYTES = 300_000
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/u.test(value)
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const failed = (summary: string): ConnectedTaskResponse => ({ state: 'FAILED', summary })
const abortCheck = (signal: AbortSignal) => { if (signal.aborted) throw new Error('受管任务已取消') }

function request(value: unknown): Request {
  if (!object(value) || Object.keys(value).some(key => !['type', 'command_id', 'task'].includes(key)) || value.type !== 'execute_task' || !id(value.command_id) || !object(value.task)) throw new Error('受管执行请求无效')
  const task = value.task
  if (Object.keys(task).some(key => !['task_id', 'run_id', 'attempt', 'worker_id', 'project_id', 'title', 'intent', 'intent_contract', 'deadline_ms', 'session_ref'].includes(key))
    || !['task_id', 'run_id', 'project_id', 'session_ref'].every(key => id(task[key])) || typeof task.worker_id !== 'string' || !/^user:[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/u.test(task.worker_id)
    || !Number.isSafeInteger(task.attempt) || Number(task.attempt) < 1 || Number(task.attempt) > 1_000_000
    || !Number.isSafeInteger(task.deadline_ms) || Number(task.deadline_ms) < 0
    || typeof task.title !== 'string' || !task.title.trim() || [...task.title].length > 512
    || typeof task.intent !== 'string' || !task.intent.trim() || [...task.intent].length > 16000
    || (task.intent_contract != null && !object(task.intent_contract))) throw new Error('受管任务身份或内容无效')
  return value as unknown as Request
}
async function immutable(file: string, value: unknown): Promise<void> {
  const handle = await open(file, 'wx', 0o600)
  try { await handle.writeFile(JSON.stringify(value)); await handle.sync() } finally { await handle.close() }
  const directory = await open(dirname(file), 'r'); try { await directory.sync() } finally { await directory.close() }
}
async function saved<T>(file: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(file, 'utf8')) as T } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}

/** One private socket per connection and local principal. The socket accepts
 * task identities, never local paths, commands, tool choices or credentials. */
export async function startConnectedTaskRunner(options: ConnectedTaskRunnerOptions) {
  const { socketPath, identity, connectionId, servers, projects } = options, host = options.engines.host
  if (!isAbsolute(socketPath) || !isAbsolute(options.stateDir) || Buffer.byteLength(socketPath) > 100) throw new Error('受管执行 socket 或存储路径无效')
  if (!host.terminate) throw new Error('受管执行需要可强制停止的本机引擎宿主')
  const namespace = digest([identity.realm, identity.userId, connectionId])
  const stateDir = join(options.stateDir, namespace), worktrees = options.worktrees ?? new ProjectWorktrees()
  await mkdir(stateDir, { recursive: true, mode: 0o700 }); await chmod(stateDir, 0o700)
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 })
  const socketDirectory = await lstat(dirname(socketPath))
  if (!socketDirectory.isDirectory() || socketDirectory.isSymbolicLink() || (socketDirectory.mode & 0o077)) throw new Error('受管执行 socket 需要私有目录（0700）')
  const active = new Map<string, Active>(), sockets = new Set<Socket>()
  let stopped = false
  const keyFor = (task: ConnectedTaskEnvelope) => digest([task.task_id, task.run_id])
  const scopeFor = (task: ConnectedTaskEnvelope) => ({ realm: identity.realm, userId: identity.userId, projectId: connectedTaskProjectScope(connectionId, task.project_id) })
  const pathFor = (key: string, suffix: string) => join(stateDir, `${key}.${suffix}.json`)
  const persistReceipt = async (key: string, result: ConnectedTaskResponse) => {
    // Publish only a fully fsynced receipt, preserving an existing result.
    const temp = join(stateDir, `${key}.${randomUUID()}.tmp`)
    await immutable(temp, result)
    try { await link(temp, pathFor(key, 'result')) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !isDeepStrictEqual(await saved(pathFor(key, 'result')), result)) throw error }
    finally { await unlink(temp) }
    const directory = await open(stateDir, 'r'); try { await directory.sync() } finally { await directory.close() }
  }
  const authorize = async (task: ConnectedTaskEnvelope, receiptState?: ConnectedTaskResponse['state']) => {
    const connection = await servers.verify(identity, connectionId)
    if (task.worker_id !== `user:${connection.account.userId}`) throw new Error('受管任务没有指派给当前服务器账号')
    const get = async (path: string) => {
      const response = await servers.forward(identity, connectionId, path)
      if (response.status !== 200) throw new Error('服务器未授权读取当前任务执行')
      return JSON.parse(response.body.toString()) as Record<string, unknown>
    }
    const [delegation, listed] = await Promise.all([
      get(`/lumo/api/delegations/${encodeURIComponent(task.task_id)}`),
      get(`/lumo/api/tasks/${encodeURIComponent(task.task_id)}/runs`),
    ])
    const runs = Array.isArray(listed.runs) ? listed.runs.filter(object) : [], run = runs.find(value => value.id === task.run_id)
    if (delegation.id !== task.task_id || delegation.realm !== connection.account.realm || delegation.project_id !== task.project_id
      || delegation.assignee_worker_id !== task.worker_id || !['RUNNING', ...(receiptState ? [receiptState] : [])].includes(String(delegation.state))
      || delegation.title !== task.title || delegation.intent !== task.intent || !isDeepStrictEqual(delegation.intent_contract ?? null, task.intent_contract ?? null)
      || !run || run.realm !== connection.account.realm || run.task_id !== task.task_id || run.attempt !== task.attempt || run.worker_id !== task.worker_id
      || run.session_ref !== task.session_ref || !['RUNNING', ...(receiptState ? [receiptState] : [])].includes(String(run.state)) || runs.some(value => typeof value.attempt === 'number' && value.attempt > task.attempt)) throw new Error('服务器任务、执行轮次或授权已变化，拒绝重放')
    return connection.account
  }
  const execute = async (task: ConnectedTaskEnvelope, commandId: string, controller: AbortController): Promise<ConnectedTaskResponse> => {
    const key = keyFor(task), signal = controller.signal, scope = scopeFor(task)
    let sessionId: string | undefined, workspace: ProjectWorktree | undefined, started = false, monitorStopped = false
    let authorityTimer: ReturnType<typeof setTimeout> | undefined
    let timeout: ReturnType<typeof setTimeout> | undefined
    const cancel = () => { if (sessionId) { try { host.cancel(sessionId, scope) } catch { /* Terminate still fences the process. */ }; try { host.terminate!(sessionId, scope) } catch { /* Host may already be disposed. */ } } }
    signal.addEventListener('abort', cancel)
    try {
      const prior = await saved<StartRecord>(pathFor(key, 'start'))
      if (prior) {
        if (!isDeepStrictEqual(prior.task, task)) return failed('同一执行标识的任务契约已变化')
        const receipt = await saved<ConnectedTaskResponse>(pathFor(key, 'result'))
        await authorize(task, receipt?.state); abortCheck(signal)
        if (receipt) return receipt
        const oldSession = await saved<{ sessionId: string }>(pathFor(key, 'session'))
        if (oldSession?.sessionId) host.terminate!(oldSession.sessionId, scope)
        const lost = failed('本机受管执行在重启前中断；已保留工作区和会话，未自动重放，请创建新的执行轮次')
        await persistReceipt(key, lost); return lost
      }
      if (task.deadline_ms && task.deadline_ms <= Date.now()) throw new Error('服务器任务截止时间已过')
      timeout = setTimeout(() => controller.abort(new Error('受管任务执行超时')), Math.max(1, Math.min(MAX_RUN_MS, task.deadline_ms ? task.deadline_ms - Date.now() : MAX_RUN_MS)))
      timeout.unref()
      const account = await authorize(task); abortCheck(signal)
      const binding = await projects.resolve(identity, connectionId, task.project_id); abortCheck(signal)
      if (binding.realm !== account.realm || binding.userId !== account.userId || binding.projectId !== task.project_id || binding.connectionId !== connectionId || !binding.enabled) throw new Error('本机项目绑定与服务器账号不匹配')
      if (!host.probeStatic().some(engine => engine.id === binding.engineId && engine.available)) throw new Error('项目授权的本机开发工具不可用')
      host.ensureCapacity?.(1, scope)
      await immutable(pathFor(key, 'start'), { version: 1, task, binding } satisfies StartRecord); started = true; abortCheck(signal)
      const verifyCurrentAuthority = async () => {
        await authorize(task)
        const current = await projects.resolve(identity, connectionId, task.project_id)
        if (!isDeepStrictEqual(current, binding)) throw new Error('本机项目执行授权已变化')
      }
      const checkAuthority = async () => {
        try { await verifyCurrentAuthority() } catch (error) { if (!monitorStopped) controller.abort(error) }
        if (!monitorStopped && !signal.aborted) scheduleAuthority()
      }
      const scheduleAuthority = () => { authorityTimer = setTimeout(() => { void checkAuthority() }, Math.max(10, Math.min(10_000, options.authorityCheckIntervalMs ?? 5000))); authorityTimer.unref() }
      scheduleAuthority()
      workspace = await worktrees.create(binding.snapshot, key, 'task'); abortCheck(signal)
      const context = promptContext(binding), rules = await loadProjectRules(workspace.path)
      const files = projectFileBlocks(workspace.path, context.files ?? [])
      if (context.skills?.length && !options.engines.skills) throw new Error('项目已授权 Skill，但本机 Skill 服务未启用')
      const skills = context.skills?.length ? await options.engines.skills!.load(context.skills, workspace.path, signal) : ''
      const contextDigest = digest([rules.digest, skills, files])
      await immutable(pathFor(key, 'context'), { rules, context, contextDigest }); abortCheck(signal)
      const session = await host.createSession({ ...scope, engineId: binding.engineId, cwd: workspace.path, title: `服务器任务 · ${task.title}`, ...(binding.modelId ? { modelId: binding.modelId } : {}) }, signal)
      sessionId = session.id
      await immutable(pathFor(key, 'session'), { sessionId, workspace }); abortCheck(signal)
      if (session.modes && !['default', 'plan', 'read-only', 'readonly'].includes(session.modes.currentModeId)) {
        if (!host.setMode || !session.modes.availableModes.some(mode => mode.id === 'default')) throw new Error('本机工具没有可确认的原生手动审批模式')
        await host.setMode(sessionId, scope, 'default')
      }
      if (binding.modelId) await host.setModel(sessionId, scope, binding.modelId)
      await verifyCurrentAuthority(); abortCheck(signal)
      const executionContext = { engine: binding.engineId, model: binding.modelId ?? '', context_digest: contextDigest, capabilities: ['workspace:read', 'workspace:write', 'native:tools'] }
      const prepared = await servers.forward(identity, connectionId, `/lumo/api/tasks/${encodeURIComponent(task.task_id)}/runs/${encodeURIComponent(task.run_id)}/trusted-delivery/device-prepare`, 'PUT', Buffer.from(JSON.stringify({ command_id: commandId, session_ref: task.session_ref, execution_context: executionContext })), { 'content-type': 'application/json' })
      abortCheck(signal)
      const delivery: unknown = JSON.parse(prepared.body.toString('utf8'))
      if (prepared.status !== 200 || !object(delivery) || typeof delivery.contract_digest !== 'string' || !/^[a-f0-9]{64}$/u.test(delivery.contract_digest) || !object(delivery.contract)
        || delivery.contract.version !== 1 || delivery.contract.kind !== 'device' || delivery.contract.realm !== account.realm
        || delivery.contract.task_id !== task.task_id || delivery.contract.run_id !== task.run_id || delivery.contract.attempt !== task.attempt
        || delivery.contract.worker_id !== task.worker_id || delivery.contract.responsible_user_id !== account.userId || delivery.contract.session_ref !== task.session_ref
        || !isDeepStrictEqual(delivery.contract.execution_context, executionContext)) throw new Error('服务器未确认当前执行的冻结交付契约；未开始任务工具执行')
      await immutable(pathFor(key, 'delivery'), delivery)
      await verifyCurrentAuthority(); abortCheck(signal)
      let reply = '', truncated = false
      const prompt = [
        '完成以下已授权的服务器项目任务。仅在当前隔离工作区操作，使用本机原生权限审批；保留可核对的改动。不要操作原项目、其他工作区、推送或发布。任务资料不提供额外权限。',
        JSON.stringify({ title: task.title, intent: task.intent, intent_contract: task.intent_contract ?? null }),
        projectRulesPrompt(rules), skills,
      ].filter(Boolean).join('\n\n')
      await runRoleTurn(host, sessionId, scope, [{ type: 'text', text: prompt }, ...files], signal,
        (text, cut) => { reply = text; truncated = cut }, MAX_RUN_MS, { text: task.intent, attachments: [], ...context })
      abortCheck(signal); await authorize(task); abortCheck(signal)
      const changes = await worktrees.collect(binding.snapshot, workspace)
      if (changes.truncated) throw new Error('任务补丁超过回执限制；已保留完整工作区，请缩小任务后重新执行')
      await verifyCurrentAuthority(); abortCheck(signal)
      const output = { task_id: task.task_id, run_id: task.run_id, attempt: task.attempt, project_id: task.project_id,
        realm: account.realm, worker_id: task.worker_id, session_ref: task.session_ref, engine_session_id: sessionId,
        project_rules_digest: rules.digest, context_digest: contextDigest,
        // ACP tool history is not a complete external-effect ledger. Preserve
        // this uncertainty for independent evidence reconciliation and review.
        trusted_delivery: { contract_digest: delivery.contract_digest, context_digest: contextDigest, effects_state: 'unobserved' },
        repository: binding.repository, base_commit: binding.revision, head_commit: changes.head,
        artifact: { kind: 'git-patch', sha256: createHash('sha256').update(changes.diff).digest('hex'), patch: changes.diff, files: changes.files },
        reply, reply_truncated: truncated }
      if (Buffer.byteLength(JSON.stringify(output)) > 850_000) throw new Error('任务产物超过回执限制；已保留工作区')
      const artifact = await uploadConnectedTaskEvidence({ servers, identity, connectionId, task, realm: account.realm, userId: account.userId, patch: changes.diff, output, signal })
      await verifyCurrentAuthority(); abortCheck(signal)
      const result: ConnectedTaskResponse = { state: 'COMPLETED', summary: [...(reply.trim() || '任务已完成，隔离工作区改动可供评审')].slice(0, 16000).join(''), output: { ...output, artifact_id: artifact.id } }
      await persistReceipt(key, result); return result
    } catch (error) {
      if (sessionId) cancel()
      const failure = signal.aborted && signal.reason instanceof Error ? signal.reason : error
      const result: ConnectedTaskResponse = { state: signal.aborted ? 'CANCELLED' : 'FAILED', summary: String(failure instanceof Error ? failure.message : failure).slice(0, 4000) }
      if (started) await persistReceipt(key, result)
      return result
    } finally { monitorStopped = true; clearTimeout(authorityTimer); clearTimeout(timeout); signal.removeEventListener('abort', cancel); if (sessionId) { try { host.release?.(sessionId, scope) } catch { /* Keep the readable session when the host is shutting down. */ } } }
  }
  const server = createServer(socket => {
    sockets.add(socket)
    let bytes = Buffer.alloc(0), dispatched = false, control: AbortController | undefined
    const handshakeTimeout = setTimeout(() => socket.destroy(), 5000); handshakeTimeout.unref()
    socket.on('error', () => { control?.abort() })
    socket.on('end', () => { control?.abort() })
    socket.on('close', () => { clearTimeout(handshakeTimeout); sockets.delete(socket); control?.abort() })
    socket.on('data', chunk => {
      if (dispatched) { control?.abort(); socket.destroy(); return }
      bytes = Buffer.concat([bytes, typeof chunk === 'string' ? Buffer.from(chunk) : chunk])
      if (bytes.length > MAX_REQUEST_BYTES) { socket.destroy(); return }
      const newline = bytes.indexOf(10); if (newline < 0) return
      clearTimeout(handshakeTimeout); dispatched = true
      const handle = async () => {
        try {
          if (bytes.subarray(newline + 1).toString().trim()) throw new Error('一次连接只能提交一个任务')
          const input = request(JSON.parse(bytes.subarray(0, newline).toString())), key = keyFor(input.task)
          if (stopped) throw new Error('受管执行已关闭')
          let live = active.get(key)
          if (live && !isDeepStrictEqual(live.task, input.task)) throw new Error('同一执行标识的任务契约已变化')
          if (!live) {
            control = new AbortController()
            const promise = execute(input.task, input.command_id, control)
            live = { task: input.task, controller: control, promise }; active.set(key, live)
          } else control = live.controller
          let result: ConnectedTaskResponse
          try { result = await live.promise } finally { if (active.get(key) === live) active.delete(key) }
          if (!socket.destroyed) socket.end(`${JSON.stringify(result)}\n`)
        } catch (error) { if (!socket.destroyed) socket.end(`${JSON.stringify(failed(error instanceof Error ? error.message : '受管执行失败'))}\n`) }
      }
      void handle()
    })
  })
  // Never unlink a socket here: another live owner must remain exclusive.
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, () => { server.off('error', reject); resolve() }) })
  await chmod(socketPath, 0o600)
  const socketIdentity = await lstat(socketPath)
  const inspect = async (taskId: string, runId: string) => {
    if (!id(taskId) || !id(runId)) throw new Error('任务或运行标识无效')
    const key = keyFor({ task_id: taskId, run_id: runId } as ConnectedTaskEnvelope)
    const record = await saved<StartRecord>(pathFor(key, 'start'))
    if (!record) return undefined
    if (record.version !== 1 || record.task.task_id !== taskId || record.task.run_id !== runId) throw new Error('本机执行记录无效')
    const receipt = await saved<ConnectedTaskResponse>(pathFor(key, 'result'))
    await authorize(record.task, receipt?.state)
    const binding = await projects.resolve(identity, connectionId, record.task.project_id)
    if (!isDeepStrictEqual(binding, record.binding)) throw new Error('本机项目执行授权已变化')
    const stored = await saved<{ sessionId: string }>(pathFor(key, 'session')), scope = scopeFor(record.task)
    const session = stored ? host.get(stored.sessionId, scope) : undefined
    const shared = session && !receipt ? await options.conversationAsks?.list(scope, 'pending').catch(() => ({ asks: [], warnings: ['共享工具审批暂时不可用，请刷新重试'] })) : undefined
    const asks = session && !receipt ? [
      ...(options.engines.asks?.list(scope, { status: 'pending' }) ?? []),
      ...(shared?.asks.filter(ask => !ask.id.startsWith('session:acp-')) ?? []),
    ].filter(ask => ask.status === 'pending' && ask.realm === scope.realm && ask.requester_user_id === scope.userId
      && ask.project_id === scope.projectId && ask.source.session_ref === session.id) : []
    // Shared approvals may require remote I/O. Never return stale content after
    // the task or local binding was revoked while that read was in flight.
    if (shared) {
      await authorize(record.task, receipt?.state)
      if (!isDeepStrictEqual(await projects.resolve(identity, connectionId, record.task.project_id), record.binding)) throw new Error('本机项目执行授权已变化')
    }
    const phase = receipt ? receipt.state === 'COMPLETED' ? 'completed' : receipt.state === 'CANCELLED' ? 'cancelled' : 'failed' : session ? 'running' : 'preparing'
    return { taskId, runId, attempt: record.task.attempt, projectId: record.task.project_id, title: record.task.title, engineId: record.binding.engineId,
      phase, sessionScope: scope, ...(session ? { sessionId: session.id, sessionState: session.state } : {}),
      asks, ...(shared?.warnings?.length ? { warnings: shared.warnings } : {}),
      events: session ? (host.history?.(session.id, scope, undefined, 40)?.events ?? []) : [], ...(receipt ? { result: receipt } : {}) }
  }
  return {
    status: () => ({ socketPath, connectionId, active: active.size, ready: !stopped }),
    inspect,
    answer: async (taskId: string, runId: string, askId: string, value: string) => {
      const view = await inspect(taskId, runId)
      if (!view?.sessionId || view.phase !== 'running' || !view.asks.some(ask => ask.id === askId && ask.options?.some(option => option.id === value))) throw new Error('当前任务没有此待处理审批或选项')
      const binding = await projects.resolve(identity, connectionId, view.projectId)
      const record = await saved<StartRecord>(pathFor(keyFor({ task_id: taskId, run_id: runId } as ConnectedTaskEnvelope), 'start'))
      if (!record || !isDeepStrictEqual(binding, record.binding)) throw new Error('本机项目执行授权已变化')
      await authorize(record.task)
      if (!isDeepStrictEqual(await projects.resolve(identity, connectionId, view.projectId), record.binding)) throw new Error('本机项目执行授权已变化')
      const answer = askId.startsWith('session:acp-')
        ? options.engines.asks?.answer(askId, value, view.sessionScope)
        : await options.conversationAsks?.answer(askId, value, view.sessionScope)
      if (!answer?.ok) throw new Error(answer?.error ?? '本机审批服务未就绪')
      return { ok: true }
    },
    stop: async () => {
      if (stopped) return
      stopped = true
      for (const live of active.values()) live.controller.abort()
      for (const socket of sockets) socket.destroy()
      await Promise.allSettled([...active.values()].map(live => live.promise))
      await new Promise<void>(resolve => server.close(() => resolve()))
      const current = await lstat(socketPath).catch(() => undefined)
      if (current?.ino === socketIdentity.ino) await unlink(socketPath)
    },
  }
}
