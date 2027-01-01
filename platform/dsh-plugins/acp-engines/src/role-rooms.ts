import { missingAdapterCapabilities, adapterCapabilityLabels } from './room-adapter-capabilities.ts'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { RoomEvents, type RoomEvent } from './role-room-events.ts'
import type { AgentSkills } from './prompt-context.ts'
import { projectFileBlocks } from './project-files.ts'
import { AttachmentStore } from './attachment-store.ts'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { sameScope, type SessionScope } from './session-scope.ts'
import { ROOM_LIMITS, RoomError, roomConfig, roomRole, roomAppearance, roomOrder, turnInput, planRoomTurn, roomPrompt, type RoleRoom, type RoomView, type RoomTurn, type RoomStep, type RoomSummary } from './role-room-model.ts'
import { RoleRoomStore } from './role-room-store.ts'
import { runRoleTurn, type RoomEngine } from './role-room-turn.ts'
import { mergeRoomTool } from './room-tools.ts'
import { assertGroupBinding, checkCoverage, repositoryOptions } from './project-repositories.ts'
import { planRecovery, type RecoveryPlan } from './project-workflow-recovery.ts'
import { workflowBudgetError } from './project-workflow-budget.ts'
import { ProjectWorkflowRunner } from './project-workflow-runner.ts'
import { PROJECT_WORKFLOW_LIMITS, capabilityList, workflowSessions, parseHandoff, projectCandidate, repositoryEntries } from './project-workflow-model.ts'
import { loadProjectRules, projectRulesPrompt } from './project-practice-rules.ts'

interface ActiveRoom { room: RoleRoom; controller: AbortController; busy: boolean; storageError?: string; releaseWorkspace?: () => void; progressTimer?: ReturnType<typeof setTimeout> }
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 2000)
const configOf = (r: RoleRoom) => roomConfig(r)
const workspace = (cwd: string) => { try { return realpathSync(cwd) } catch { return cwd } }

/** Coordination owns role metadata only; EngineHost remains the execution and permission authority. */
export class RoleRooms {
  private active = new Map<string, ActiveRoom>()
  private events = new RoomEvents()
  constructor(private readonly host: RoomEngine, private readonly store = new RoleRoomStore(), private readonly attachments = new AttachmentStore(), private readonly skills?: AgentSkills) {}
  listAgents(scope: SessionScope) { return this.store.listAgents(scope) }
  skillDependencies(id: string, commands: string[], scope: SessionScope) { return this.store.skillDependencies(id, commands, scope) }
  async scenarioSkills(value: unknown, signal?: AbortSignal) {
    const cwd = (value as { cwd?: unknown } | null)?.cwd
    let path: string
    try {
      if (typeof cwd !== 'string' || cwd.length > 4096 || !isAbsolute(cwd) || !statSync(cwd).isDirectory()) throw new Error('invalid workspace')
      path = realpathSync(cwd)
    } catch { throw new RoomError('需要已有的工作区绝对路径', 400) }
    if (!this.skills) throw new RoomError('Skill 服务未启用，可在高级配置中手动引用技能', 501)
    return this.skills.list(path, signal)
  }
  saveAgent(value: unknown, scope: SessionScope) { return this.store.saveAgent(value, scope) }
  removeAgent(id: string, scope: SessionScope) { this.store.removeAgent(id, scope) }
  sessionOwner(id: string, scope: SessionScope) { return [...this.active.values()].map(l => l.room).find(r => sameScope(r, scope) && (r.roles.some(role => role.sessionId === id) || r.workflows?.some(run => workflowSessions(run).includes(id)))) ?? this.store.sessionOwner(id, scope) }
  workspaceBusy(cwd: string) { return [...this.active.values()].some(l => l.busy && l.room.cwd === workspace(cwd)) }
  list(scope: SessionScope, options: { includeArchived?: boolean; q?: string } = {}): RoomSummary[] {
    return this.store.summaries(scope, options).map(r => ({ ...r, busy: this.active.get(r.id)?.busy ?? false }))
  }
  history(id: string, scope: SessionScope, before?: string, limit = 12) {
    const room = this.owned(id, scope)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > ROOM_LIMITS.turns) throw new RoomError('历史分页大小无效', 400)
    const end = before ? room.turns.findIndex(t => t.id === before) : room.turns.length
    if (end < 0) throw new RoomError('历史游标不存在', 400)
    const start = Math.max(0, end - limit)
    return { turns: structuredClone(room.turns.slice(start, end)), revision: room.revision ?? 0, ...(start ? { nextCursor: room.turns[start]!.id } : {}) }
  }
  subscribe(id: string, scope: SessionScope, after: number | undefined, listener: (event: RoomEvent) => void) {
    return this.events.subscribe(this.view(id, scope), after, listener)
  }
  private sessionState(room: RoleRoom) {
    const options = repositoryOptions(room)
    const visible = room.workflows?.filter(run => {
      try { assertGroupBinding(room, run); return true } catch { return false }
    })
    return { ...(options ? {repositoryOptions: options} : {}),
      ...(visible && visible.length !== room.workflows?.length ? {workflows: structuredClone(visible)} : {}),
      sessionModels: Object.fromEntries(room.roles.flatMap(r => {
      const models = r.sessionId ? this.host.get(r.sessionId, room)?.models : undefined
      return models ? [[r.id, models]] : []
    })), sessionStates: Object.fromEntries(room.roles.map(r => [r.id, r.sessionId ? this.host.get(r.sessionId, room)?.state ?? 'missing' : 'new'])) }
  }
  view(id: string, scope: SessionScope): RoomView {
    const room = this.owned(id, scope), live = this.active.get(id)
    return { ...structuredClone(room), ...this.sessionState(room), busy: live?.busy ?? false,
      ...(live?.storageError ? { error: `群组记录保存失败：${live.storageError}。请核对状态后重试操作。` } : {}) }
  }
  create(value: unknown, scope: SessionScope): RoomView {
    const config = roomConfig(value)
    if (!isAbsolute(config.cwd) || !statSync(config.cwd).isDirectory()) throw new RoomError('需要已有的工作区绝对路径', 400)
    config.cwd = realpathSync(config.cwd)
    for (const role of config.roles) {
      const engine = this.host.probeStatic().find(engine => engine.id === role.engineId)
      const missing = missingAdapterCapabilities(role.requiredAdapterCapabilities, engine?.adapterCapabilities)
      if (missing.length) throw new RoomError(`${role.name} 所选引擎缺少必要能力：${missing.map(key => adapterCapabilityLabels[key]).join('、')}`, 400)
    }
    const previous = this.store.get(config.id)
    if (previous) {
      if (!sameScope(previous, scope) || !isDeepStrictEqual(configOf(previous), config)) throw new RoomError('房间标识冲突')
      return this.view(previous.id, scope)
    }
    const now = new Date().toISOString()
    this.store.put({ ...config, ...scope, turns: [], createdAt: now, updatedAt: now, revision: 1 })
    return this.view(config.id, scope)
  }
  setAppearance(id: string, value: unknown, scope: SessionScope): RoomView {
    const room = this.owned(id, scope); this.assertIdle(room)
    const next = { ...room, appearance: roomAppearance(value) }
    this.save(next, true)
    return this.view(id, scope)
  }
  /**
   * 调整发言顺序与主导者。只改房间元数据，不动任何已建立的会话：
   * 接力按新顺序依次发言，讨论由新的协调助理最后汇总。
   */
  reorder(id: string, value: unknown, scope: SessionScope): RoomView {
    const room = this.owned(id, scope); this.assertIdle(room)
    const { order, coordinatorId } = roomOrder(value, room)
    if (order.every((roleId, index) => room.roles[index]?.id === roleId) && room.coordinatorId === coordinatorId) return this.view(id, scope)
    const next = structuredClone(room)
    next.roles = order.map(roleId => next.roles.find(role => role.id === roleId)!)
    next.coordinatorId = coordinatorId
    this.save(next, true)
    return this.view(id, scope)
  }
  configureRole(id: string, value: unknown, scope: SessionScope): RoomView {
    const room = this.owned(id, scope); this.assertIdle(room)
    const input = value as { roleId?: unknown; engineId?: unknown; modelId?: unknown } | null
    const role = room.roles.find(role => role.id === input?.roleId)
    if (!role) throw new RoomError('角色不存在', 404)
    const config = roomRole({ ...role, engineId: input?.engineId, modelId: input?.modelId })
    if (!this.host.probeStatic().some(engine => engine.id === config.engineId && engine.available)) throw new RoomError('所选工具未就绪', 400)
    if (role.engineId === config.engineId && role.modelId === config.modelId) return this.view(id, scope)
    // Release the old idle handle before committing. A failed disk write leaves
    // its detached session recoverable through the original room configuration.
    if (role.sessionId) {
      if (this.host.release) this.host.release(role.sessionId, scope)
      else this.host.close(role.sessionId, scope)
    }
    const next = structuredClone(room), replacement = next.roles.find(item => item.id === role.id)!
    delete replacement.sessionId; delete replacement.modelId
    Object.assign(replacement, config)
    this.save(next, true)
    return this.view(id, scope)
  }
  metadata(id: string, value: unknown, scope: SessionScope): RoomView {
    const room = this.owned(id, scope); this.assertIdle(room)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RoomError('话题信息无效', 400)
    const input = value as { name?: unknown; archived?: unknown; pinned?: unknown }
    if ((input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 80))
      || (input.archived !== undefined && typeof input.archived !== 'boolean') || (input.pinned !== undefined && typeof input.pinned !== 'boolean')) throw new RoomError('话题信息无效', 400)
    if (input.archived === true) this.releaseHandles(room, scope)
    const next = { ...room, ...(input.name !== undefined ? { name: (input.name as string).trim() } : {}),
      ...(input.archived !== undefined ? { archived: input.archived as boolean } : {}), ...(input.pinned !== undefined ? { pinned: input.pinned as boolean } : {}) }
    this.save(next, true); return this.view(id, scope)
  }
  continueTopic(id: string, value: unknown, scope: SessionScope): RoomView {
    const source = this.owned(id, scope); this.assertIdle(source)
    const input = value as { id?: unknown; name?: unknown; summary?: unknown } | null
    if (!input || typeof input.summary !== 'string' || !input.summary.trim() || input.summary.length > ROOM_LIMITS.summary) throw new RoomError('续接摘要不能为空，最多 12000 字符', 400)
    const config = roomConfig({ ...source, id: input.id ?? randomUUID(), name: input.name ?? source.name })
    if (config.id === source.id) throw new RoomError('新话题需要不同标识', 400)
    for (const role of config.roles) {
      const engine = this.host.probeStatic().find(engine => engine.id === role.engineId)
      const missing = missingAdapterCapabilities(role.requiredAdapterCapabilities, engine?.adapterCapabilities)
      if (missing.length) throw new RoomError(`${role.name} 所选引擎缺少必要能力：${missing.map(key => adapterCapabilityLabels[key]).join('、')}`, 400)
    }
    const previous = this.store.get(config.id)
    if (previous) {
      if (!sameScope(previous, scope) || previous.handoff?.roomId !== id || previous.handoff.summary !== input.summary.trim()
        || !isDeepStrictEqual(configOf(previous), config)) throw new RoomError('续接话题标识冲突')
      return this.view(previous.id, scope)
    }
    this.releaseHandles(source, scope)
    const now = new Date().toISOString(), next: RoleRoom = { ...config, ...scope, createdAt: now, updatedAt: now, revision: 1, turns: [],
      handoff: { roomId: id, summary: input.summary.trim(), createdAt: now } }
    source.archived = true; this.bump(source)
    this.store.putMany([source, next]); this.events.publish(this.view(id, scope), true)
    return this.view(next.id, scope)
  }
  send(id: string, value: unknown, scope: SessionScope): RoomView {
    const input = turnInput(value), room = this.owned(id, scope)
    const previous = room.turns.find(t => t.id === input.id)
    if (previous) {
      if (JSON.stringify(turnInput(previous)) !== JSON.stringify(input)) throw new RoomError('消息标识已用于不同内容')
      return this.view(id, scope)
    }
    const steps = planRoomTurn(room, input)
    if (input.attachments?.length) {
      try { input.attachments = this.attachments.resolve(input.attachments, scope) }
      catch (error) { throw new RoomError(message(error), 400) }
    }
    if ((input.skills?.length || room.roles.some(role => steps.some(step => step.roleId === role.id) && role.skills?.length)) && !this.skills) throw new RoomError('Skill 服务未启用', 400)
    try { projectFileBlocks(room.cwd, input.files ?? []) } catch (error) { throw new RoomError(message(error), 400) }
    this.assertIdle(room)
    if (room.archived) throw new RoomError('此话题已归档，请取消归档或继续新话题')
    if (this.host.list(scope).some(s => workspace(s.cwd) === room.cwd && (s.state === 'running' || s.state === 'starting'))) throw new RoomError('此工作区仍有引擎在执行，请等待停止确认或结束对应会话')
    if (room.turns.length >= ROOM_LIMITS.turns) throw new RoomError('此房间已达到 24 轮上限，请使用摘要继续新话题')
    for (const step of steps) {
      const role = room.roles.find(r => r.id === step.roleId)!
      if (!this.host.probeStatic().some(e => e.id === role.engineId && e.available)) throw new RoomError(`「${role.name}」的引擎不可用`)
      if (role.sessionId && !['idle', 'detached'].includes(this.host.get(role.sessionId, scope)?.state ?? 'missing')) throw new RoomError(`「${role.name}」需要恢复或释放会话后再继续`)
    }
    const requiredRoles = room.roles.filter(r => steps.some(step => step.roleId === r.id))
    const reserve = this.host.reserveWorkspace?.(room.cwd, `room:${id}`)
    let live: ActiveRoom
    try {
      this.capacity(requiredRoles, scope)
      this.attachments.retain(`room:${id}:turn:${input.id}`, input.attachments ?? [], scope)
      const turn: RoomTurn = { ...input, state: 'running', steps, createdAt: new Date().toISOString() }
      room.turns.push(turn); this.bump(room); this.store.put(room)
      live = { room, controller: new AbortController(), busy: true, ...(reserve ? { releaseWorkspace: reserve } : {}) }; this.active.set(id, live)
    } catch (error) { reserve?.(); try { this.attachments.releaseOwner(`room:${id}:turn:${input.id}`, scope) } catch { /* Preserve the original acceptance error. */ } throw error }
    const turn = room.turns.at(-1)!
    this.events.publish(this.view(id, scope))
    void this.execute(live, turn)
    return this.view(id, scope)
  }
  async connectRole(id: string, roleId: string, scope: SessionScope): Promise<RoomView> {
    const room = this.owned(id, scope); this.assertIdle(room)
    const role = room.roles.find(r => r.id === roleId)
    if (!role) throw new RoomError('角色不存在', 404)
    this.capacity([role], scope)
    const live: ActiveRoom = { room, controller: new AbortController(), busy: true }; this.active.set(id, live)
    try {
      if (role.sessionId) {
        if (this.host.get(role.sessionId, scope)?.state === 'detached') await this.host.resume(role.sessionId, scope, live.controller.signal)
        else if (!this.host.get(role.sessionId, scope)) throw new RoomError('会话已失效，请结束角色会话后重连')
      } else {
        const session = await this.host.createSession({ realm: room.realm, userId: room.userId, ...(room.projectId ? { projectId: room.projectId } : {}), cwd: room.cwd, engineId: role.engineId, title: `${room.name} · ${role.name}` }, live.controller.signal)
        role.sessionId = session.id
        this.persist(live)
      }
      await this.applyRoleModel(role, scope)
    } finally { this.finishActivity(live) }
    return this.view(id, scope)
  }
  async setModel(id: string, roleId: string, modelId: string, scope: SessionScope): Promise<RoomView> {
    const room = this.owned(id, scope); this.assertIdle(room)
    const role = room.roles.find(r => r.id === roleId)
    if (!role?.sessionId) throw new RoomError('请先连接此角色的会话')
    const live: ActiveRoom = { room, controller: new AbortController(), busy: true }; this.active.set(id, live)
    try {
      await this.host.setModel(role.sessionId, scope, modelId)
    } finally {
      // The engine may have accepted the change even if its recovery-index write failed.
      const current = this.host.get(role.sessionId, scope)?.modelId
      if (current) role.modelId = current
      try { this.persist(live) } finally { this.finishActivity(live) }
    }
    return this.view(id, scope)
  }
  stop(id: string, scope: SessionScope): RoomView {
    const room = this.owned(id, scope)
    this.active.get(id)?.controller.abort()
    for (const sessionId of [...room.roles.flatMap(r => r.sessionId ? [r.sessionId] : []), ...(room.workflows ?? []).flatMap(workflowSessions)]) {
      if (this.host.get(sessionId, scope)?.state === 'running') this.host.cancel(sessionId, scope)
    }
    return this.view(id, scope)
  }
  async workflow(id: string, value: unknown, scope: SessionScope): Promise<RoomView> {
    const input = value as { action?: string; taskIds?: unknown; reason?: unknown; id?: string; runId?: string; roles?: unknown; handoff?: unknown; expected?: string; repositoryId?: string; candidate?: string } | undefined
    if (!input || !['prepare', 'update', 'suggest', 'run', 'merge', 'validate', 'reconcile', 'resume', 'repair', 'terminate', 'capabilities', 'roles','handoff'].includes(input.action ?? '')) throw new RoomError('项目流程操作无效', 400)
    const room = this.owned(id, scope), runner = new ProjectWorkflowRunner(this.host, undefined, this.skills)
    if (input.action === 'capabilities' || input.action === 'roles') {
      this.assertIdle(room)
      if (!Array.isArray(input.roles) || input.roles.length !== room.roles.length || input.roles.some(role => !role || typeof role !== 'object' || Array.isArray(role) || typeof role.id !== 'string')
        || new Set(input.roles.map(role => role.id)).size !== room.roles.length) throw new RoomError('角色能力配置无效', 400)
      const patches = input.roles as Array<{ id: string; capabilities: unknown; instruction?: unknown; skills?: unknown }>, next = structuredClone(room)
      for (const patch of patches) if (!room.roles.some(role => role.id === patch.id)) throw new RoomError('成员不存在', 400)
      next.roles = room.roles.map(role => {
        const patch = patches.find(p => p.id === role.id)!
        const updated = { ...role, capabilities: capabilityList(patch.capabilities), instruction: input.action === 'roles' ? patch.instruction : role.instruction,
          skills: input.action === 'roles' && Object.hasOwn(patch, 'skills') ? patch.skills : role.skills }
        const result = { ...role, ...roomRole(updated) }
        if (!updated.skills || (Array.isArray(updated.skills) && !updated.skills.length)) delete result.skills
        return result
      })
      for (const draft of next.workflows ?? []) if (draft.state === 'draft') runner.update(next, draft, {})
      this.save(next, true); return this.view(id, scope)
    }
    const digest = createHash('sha256').update(JSON.stringify(value)).digest('hex')
    const previous = input.action === 'prepare' ? room.workflows?.find(run => run.id === input.id) : undefined
    if (previous) { if (previous.requestDigest !== digest) throw new RoomError('流程标识已用于不同配置'); return this.view(id, scope) }
    const run = input.action !== 'prepare' ? room.workflows?.find(run => run.id === input.runId) : undefined
    if (input.action !== 'prepare' && !run) throw new RoomError('项目流程不存在', 404)
    if (run?.group && input.action !== 'terminate') {
      assertGroupBinding(room, run)
      if (input.action === 'handoff') throw new RoomError('多仓流程不能向未支持选仓的项目计划移交')
      if (input.action === 'merge' && (!repositoryEntries(run).some(e => e.id === input.repositoryId)
        || input.candidate !== projectCandidate(run))) throw new RoomError('请选择目标仓库并重新确认当前组合版本')
      if (['run', 'validate', 'resume', 'repair'].includes(input.action!)) checkCoverage(run)
    }
    if (run && input.action === 'handoff') {
      this.assertIdle(room)
      const target = parseHandoff(input.handoff), old = run.handoff
      if (room.archived || (run.state !== 'draft' && run.state !== 'managed')) throw new RoomError('只有未运行的草稿可以移交')
      if (!old && (input.expected !== run.updatedAt || !target.payload)) throw new RoomError('计划已变化，请重新确认')
      if (old && (old.project !== target.project || old.connection !== target.connection || old.realm !== target.realm || old.user !== target.user ||
        (old.plan ? target.plan !== old.plan : !target.plan && target.payload !== old.payload))) throw new RoomError('流程已移交，不能更换计划或目标')
      run.state = 'managed'; run.handoff = target; run.updatedAt = new Date().toISOString()
      this.save(room,true);return this.view(id,scope)
    }
    if (run?.handoff) throw new RoomError('此流程已交由项目管理，请从项目工作台操作')
    if (input.action === 'terminate') {
      if (!this.host.terminate) throw new RoomError('当前引擎宿主不支持强制结束')
      this.active.get(id)?.controller.abort()
      for (const sessionId of workflowSessions(run!)) if (['running', 'starting'].includes(this.host.get(sessionId, scope)?.state ?? '')) this.host.terminate(sessionId, scope)
      return this.view(id, scope)
    }
    if (run && ((input.action === 'run' && run.state !== 'draft') || (input.action === 'merge' && run.state === 'merged') || (input.action === 'suggest' && run.state === 'planning'))) return this.view(id, scope)
    this.assertIdle(room)
    if (room.archived) throw new RoomError('请先恢复归档话题')
    if (input.action === 'update') { runner.update(room, run!, value); this.save(room, true); return this.view(id, scope) }
    if (input.action === 'prepare' && (room.workflows?.length ?? 0) >= 16) throw new RoomError('此话题已有 16 个项目流程，请继续新话题')
    if (input.action === 'suggest' && run!.state !== 'draft') throw new RoomError('只有草稿可以请求拆解建议')
    if (input.action === 'merge' && run!.state !== 'ready') throw new RoomError('只有测试和独立评审通过的流程可以合并')
    if (input.action === 'validate' && (!['failed', 'cancelled', 'interrupted', 'ready'].includes(run!.state) || run!.tasks.some(t => t.state !== 'completed'))) throw new RoomError('请先完成实现任务并核对隔离工作区，再重新验收')
    if (input.action === 'reconcile' && !['failed', 'cancelled', 'interrupted', 'ready'].includes(run!.state)) throw new RoomError('当前流程无需核对合并回执')
    if (input.action === 'run' && !run!.checks.length) throw new RoomError('请先配置至少一条实际验收命令')
    let recovery: RecoveryPlan | undefined
    if (run && ['run', 'suggest', 'resume', 'repair', 'validate'].includes(input.action!)) {
      if (input.action === 'resume' || input.action === 'repair') {
        if (room.workflows?.at(-1) !== run) throw new RoomError('只允许恢复或返工最新流程')
        try { recovery = planRecovery(run, input) } catch (error) { throw new RoomError(message(error), 400) }
      }
      if (input.action === 'validate' && run.group?.merged.length) throw new RoomError('已有仓库合入，请先核对合入回执')
      if ((recovery || input.action === 'validate') && (run.previousEvidence?.length ?? 0) >= PROJECT_WORKFLOW_LIMITS.previousEvidence)
        throw new RoomError('已保留 8 次验收记录，请沿用配置新建流程')
      const exhausted = workflowBudgetError(run)
      if (exhausted) throw new RoomError(exhausted)
    }
    const releases: (() => void)[] = []
    const releaseWorkspace = () => { for (const release of releases.splice(0).reverse()) release() }
    try {
      for (const cwd of [room.cwd, ...(run?.group?.peers ?? []).map(peer => peer.repository.root)]) {
        const release = this.host.reserveWorkspace?.(cwd, `room:${id}`)
        if (release) releases.push(release)
      }
    } catch (error) { releaseWorkspace(); throw error }
    const live: ActiveRoom = { room, controller: new AbortController(), busy: true, releaseWorkspace }
    this.active.set(id, live)
    if (input.action === 'prepare') {
      try {
        const prepared = await runner.prepare(room, value)
        prepared.requestDigest = digest
        room.workflows = [...(room.workflows ?? []), prepared]; this.persist(live)
      } finally { releaseWorkspace?.(); this.finishActivity(live) }
      return this.view(id, scope)
    }
    const originalState = run!.state, originalTime = run!.updatedAt
    // Consume the confirmed revision in the first durable write, before Git or model work.
    run!.updatedAt = new Date(Math.max(Date.now(), Date.parse(originalTime) + 1)).toISOString()
    run!.state = input.action === 'suggest' ? 'planning' : input.action === 'merge' ? 'merging' : input.action === 'reconcile' ? originalState : input.action === 'validate' ? 'validating' : 'running'
    try { this.persist(live) } catch (error) { run!.state = originalState; run!.updatedAt = originalTime; releaseWorkspace?.(); live.busy = false; this.active.delete(id); throw error }
    void runner.perform(room, run!, input.action as Parameters<ProjectWorkflowRunner['perform']>[2], () => this.persist(live), live.controller.signal, input.repositoryId, recovery)
      .catch(error => { live.storageError = message(error); live.controller.abort() })
      .finally(() => { releaseWorkspace?.(); try { this.finishActivity(live) } catch (error) { live.storageError = message(error); this.notify(room, true) } })
    return this.view(id, scope)
  }
  async resume(id: string, scope: SessionScope): Promise<RoomView> {
    const room = this.owned(id, scope); this.assertIdle(room)
    this.capacity(room.roles.filter(r => r.sessionId), scope)
    const live: ActiveRoom = { room, controller: new AbortController(), busy: true }; this.active.set(id, live)
    try {
      for (const role of room.roles) {
        if (live.controller.signal.aborted) throw new RoomError('恢复已停止')
        if (role.sessionId && this.host.get(role.sessionId, scope)?.state === 'detached') {
          await this.host.resume(role.sessionId, scope, live.controller.signal)
          await this.applyRoleModel(role, scope)
        }
      }
    } finally { this.finishActivity(live) }
    return this.view(id, scope)
  }
  release(id: string, scope: SessionScope, remove = false): RoomView | { ok: true } {
    const room = this.owned(id, scope); this.assertIdle(room)
    this.releaseHandles(room, scope, remove)
    if (remove) {
      this.store.remove(id); this.attachments.releaseOwner(`room:${id}`, scope)
      for (const turn of room.turns) this.attachments.releaseOwner(`room:${id}:turn:${turn.id}`, scope)
      this.active.delete(id); this.events.remove(id)
      return { ok: true }
    }
    this.active.delete(id); this.save(room, true); return this.view(id, scope)
  }
  private releaseHandles(room: RoleRoom, scope: SessionScope, remove = false): void {
    for (const sessionId of (room.workflows ?? []).flatMap(workflowSessions)) {
      if (remove && this.host.delete) this.host.delete(sessionId, scope)
      else if (this.host.release) this.host.release(sessionId, scope)
      else this.host.close(sessionId, scope)
    }
    // Commit each handle so a failed release leaves the remaining controls recoverable.
    for (const role of room.roles) {
      if (!role.sessionId) continue
      const sessionId = role.sessionId
      if (remove && this.host.delete) { this.host.delete(sessionId, scope); this.attachments.releaseOwner(`session:${sessionId}`, scope) }
      else if (this.host.release) this.host.release(sessionId, scope)
      else this.host.close(sessionId, scope)
      if (remove || this.host.get(sessionId, scope)?.state !== 'detached') delete role.sessionId
      this.store.put(room)
    }
  }
  private capacity(roles: RoleRoom['roles'], scope: SessionScope): void {
    const count = roles.filter(r => !r.sessionId || this.host.get(r.sessionId, scope)?.state === 'detached').length
    this.host.ensureCapacity?.(count, scope, roles.flatMap(r => r.sessionId ? [r.sessionId] : []))
  }
  private bump(room: RoleRoom): void { room.revision = (room.revision ?? 0) + 1; room.updatedAt = new Date().toISOString() }
  /**
   * 把角色保存的模型应用到会话。工具当前列表里已经没有这个模型时（切换工具换过模型或供应商），
   * 不让整轮协作失败：沿用工具自己的当前模型，并把差异交给调用方提示出来。
   */
  private async applyRoleModel(role: RoleRoom['roles'][number], scope: SessionScope, notice?: (text: string) => void): Promise<void> {
    if (!role.sessionId || !role.modelId) return
    const models = this.host.get(role.sessionId, scope)?.models
    if (models?.availableModels.length && !models.availableModels.some(model => model.id === role.modelId)) {
      notice?.(`「${role.name}」已保存的模型 ${role.modelId} 不在工具当前提供的列表中，本轮沿用工具当前模型${models.currentModelId ? `（${models.currentModelId}）` : ''}。`)
      return
    }
    await this.host.setModel(role.sessionId, scope, role.modelId)
  }
  private notify(room: RoleRoom, refresh = false): void {
    const live = this.active.get(room.id), last = room.turns.at(-1)
    this.events.publish({ ...room, turns: last ? [structuredClone(last)] : [], ...this.sessionState(room), busy: live?.busy ?? false,
      ...(live?.storageError ? { error: `群组记录保存失败：${live.storageError}` } : {}) }, refresh)
  }
  private finishActivity(live: ActiveRoom): void {
    live.busy = false
    this.bump(live.room)
    if (!live.storageError) {
      try { this.store.put(live.room); this.active.delete(live.room.id) }
      catch (error) { live.storageError = message(error); throw error }
      finally { this.notify(live.room, true) }
    } else this.notify(live.room, true)
  }
  private save(room: RoleRoom, refresh = false): void { this.bump(room); this.store.put(room); this.notify(room, refresh) }
  dispose(): void { for (const live of this.active.values()) live.controller.abort() }
  private owned(id: string, scope: SessionScope): RoleRoom {
    const room = this.active.get(id)?.room ?? this.store.get(id)
    if (!room || !sameScope(room, scope)) throw new RoomError('协作房间不存在', 404)
    return room
  }
  private assertIdle(room: RoleRoom): void {
    if (this.active.get(room.id)?.busy) throw new RoomError('此房间正在协作，请先停止或等待完成')
    if ([...this.active.values()].some(l => l.busy && l.room.cwd === room.cwd)) throw new RoomError('此工作区已有协作回合，请等待完成')
    if (this.host.workspaceBusy?.(room.cwd, `room:${room.id}`)) throw new RoomError('此工作区仍有引擎在执行，请等待停止确认或结束对应会话')
    if ((room.workflows ?? []).flatMap(workflowSessions).some(id => ['running', 'starting'].includes(this.host.get(id, room)?.state ?? ''))) throw new RoomError('项目任务仍在执行或等待停止确认，请核对成员会话')
    const live = this.active.get(room.id)
    if (live?.storageError) { this.store.put(live.room); this.active.delete(room.id) }
  }
  private persist(live: ActiveRoom): void {
    try { this.bump(live.room); this.store.put(live.room); delete live.storageError; this.notify(live.room, true) }
    catch (error) { live.storageError = message(error); throw error }
  }
  private async execute(live: ActiveRoom, turn: RoomTurn): Promise<void> {
    const { room, controller } = live
    // 流式文本与工具调用共用一个节流窗口：既让界面跟得上，也不把每次事件都写盘。
    const touch = () => { if (!live.progressTimer) live.progressTimer = setTimeout(() => { delete live.progressTimer; this.bump(room); this.notify(room) }, 50) }
    let activeStep: RoomStep | undefined
    try {
      const skillText = turn.skills?.length ? await this.skills!.load(turn.skills, room.cwd, controller.signal) : ''
      const roleSkillTexts = new Map<string, string>()
      for (const step of turn.steps) {
        const role = room.roles.find(role => role.id === step.roleId)!
        const names = role.skills?.filter(name => !turn.skills?.includes(name)) ?? []
        if (names.length) roleSkillTexts.set(role.id, await this.skills!.load(names, room.cwd, controller.signal))
      }
      const rulesText = projectRulesPrompt(await loadProjectRules(room.cwd))
      const fileBlocks = projectFileBlocks(room.cwd, turn.files ?? [])
      // Connect every planned member before the first prompt so capacity/setup errors cannot dispatch a partial relay.
      for (const step of turn.steps) {
        if (controller.signal.aborted) throw new RoomError('协作已停止')
        activeStep = step
        const role = room.roles.find(r => r.id === step.roleId)!
        if (!role.sessionId) {
          const session = await this.host.createSession({ realm: room.realm, userId: room.userId, ...(room.projectId ? { projectId: room.projectId } : {}), cwd: room.cwd, engineId: role.engineId, title: `${room.name} · ${role.name}` }, controller.signal)
          role.sessionId = session.id
          this.persist(live)
        }
        if (this.host.get(role.sessionId, room)?.state === 'detached') await this.host.resume(role.sessionId, room, controller.signal)
        if (controller.signal.aborted) throw new RoomError('协作已停止')
        await this.applyRoleModel(role, room, text => { (turn.notices ??= []).push(text) })
      }
      activeStep = undefined
      for (const step of turn.steps) {
        activeStep = step
        const role = room.roles.find(r => r.id === step.roleId)!
        if (controller.signal.aborted) throw new RoomError('协作已停止')
        step.engineId = role.engineId
        step.state = 'running'; step.startedAt = new Date().toISOString(); this.save(room)
        let prompt = this.attachments.prompt(roomPrompt(room, turn, step), turn.attachments ?? [], room, this.host.get(role.sessionId!, room)?.capabilities)
        const roleSkillText = roleSkillTexts.get(role.id) ?? ''
        if (rulesText || skillText || roleSkillText || fileBlocks.length) prompt = [...(typeof prompt === 'string' ? [{ type: 'text' as const, text: prompt }] : prompt), ...(rulesText ? [{ type: 'text' as const, text: rulesText }] : []), ...(skillText ? [{ type: 'text' as const, text: skillText }] : []), ...(roleSkillText ? [{ type: 'text' as const, text: roleSkillText }] : []), ...fileBlocks]
        this.attachments.retain(`session:${role.sessionId!}`, turn.attachments ?? [], room)
        const missing = missingAdapterCapabilities(role.requiredAdapterCapabilities, this.host.adapterManifest?.(role.engineId, role.sessionId)?.capabilities)
        if (missing.length) throw new RoomError(`${role.name} 的实际引擎握手不满足必要能力：${missing.map(key => adapterCapabilityLabels[key]).join('、')}`)
        await runRoleTurn(this.host, role.sessionId!, room, prompt, controller.signal, (text, truncated) => {
          step.text = text; step.truncated = truncated
          touch()
        }, undefined,
          turn.attachments?.length || skillText || fileBlocks.length ? { text: turn.text, attachments: turn.attachments ?? [], ...(turn.skills ? { skills: turn.skills } : {}), ...(turn.files ? { files: turn.files } : {}) } : undefined, `room:${room.id}`,
          patch => { step.tools = mergeRoomTool(step.tools, patch, step.text.length); touch() },
          usage => { step.contextUsage = usage; touch() },
          metrics => { Object.assign(step, metrics) })
        step.state = 'completed'; step.endedAt = new Date().toISOString(); this.save(room)
      }
      turn.state = 'completed'
    } catch (error) {
      turn.state = controller.signal.aborted ? 'cancelled' : 'failed'
      const role = room.roles.find(role => role.id === activeStep?.roleId)
      turn.error = message(!controller.signal.aborted && role ? `「${role.name}」${activeStep?.state === 'running' ? '执行' : '连接'}失败：${message(error)}` : error)
      for (const step of turn.steps) {
        if (step.state === 'running' || step === activeStep) { step.state = turn.state; step.error = turn.error; step.endedAt ??= new Date().toISOString() }
        else if (step.state === 'pending') step.state = controller.signal.aborted ? 'cancelled' : 'skipped'
      }
    } finally {
      clearTimeout(live.progressTimer); live.busy = false; live.releaseWorkspace?.()
      try { this.save(room); this.active.delete(room.id) }
      catch (error) { live.storageError = message(error); turn.state = 'interrupted'; turn.error = `协作记录写入失败：${live.storageError}。请核对引擎结果，不要重复发送。`; this.bump(room); this.notify(room) }
    }
  }
}
