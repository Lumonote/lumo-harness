import { assertCurrentHandoff, validateHandoff } from './handoff.ts'
import type { ContextHandoff } from '../../../shared/seam-contracts/context-handoff.ts'
import { TeamError, completeTask, failTask, taskById, memberByName, type TeamState, type TeamTask } from './model.ts'
import type { MemberOutcome } from './roster.ts'

/** Persisted before dispatch; an unknown execution must never be blindly replayed. */
export interface TaskExecution {
  attempt: number
  dispatchId: string
  provider: string
  state: 'starting' | 'running' | 'finished' | 'unknown'
  runId?: string
  stop?: { state: 'requested' | 'confirmed' | 'unknown'; requestedAt: number }
  result?: TaskResultEnvelope
  handoff?: ContextHandoff
  finalizedAt?: number
}

export interface TaskResultEnvelope {
  version: 1
  teamId: string
  taskId: string
  attempt: number
  dispatchId: string
  member: string
  runId: string
  ok: boolean
  text: string
  stopReason: string
  evidence: string[]
  diagnostic?: string
}

export function resultEnvelope(teamId: string, task: TeamTask, outcome: MemberOutcome): TaskResultEnvelope {
  if (!task.execution || !task.assignee) throw new TeamError('缺少执行身份', 'BAD_STATE')
  return { version: 1, teamId, taskId: task.id, attempt: task.attempt,
    dispatchId: task.execution.dispatchId, member: task.assignee, ...outcome,
    evidence: [`run:${outcome.runId}`] }
}

export function parseResultEnvelope(value: unknown): TaskResultEnvelope | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const r = value as Record<string, unknown>
  if (r.version !== 1 || !Number.isSafeInteger(r.attempt) || (r.attempt as number) < 1
    || ['teamId', 'taskId', 'dispatchId', 'member', 'runId', 'stopReason'].some(k => typeof r[k] !== 'string' || !r[k])
    || typeof r.ok !== 'boolean' || typeof r.text !== 'string'
    || r.ok !== (r.stopReason === 'completed') || !Array.isArray(r.evidence)
    || r.evidence.length !== 1 || r.evidence[0] !== `run:${r.runId}`
    || (r.diagnostic !== undefined && typeof r.diagnostic !== 'string')) return undefined
  return r as unknown as TaskResultEnvelope
}

export function parseExecution(value: unknown): TaskExecution | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('execution 不是对象')
  const e = value as TaskExecution
  if (!Number.isSafeInteger(e.attempt) || e.attempt < 1 || typeof e.dispatchId !== 'string' || !e.dispatchId
    || typeof e.provider !== 'string' || !e.provider || !['starting', 'running', 'finished', 'unknown'].includes(e.state)
    || (e.runId !== undefined && (typeof e.runId !== 'string' || !e.runId))
    || (e.stop !== undefined && (!e.stop || !['requested', 'confirmed', 'unknown'].includes(e.stop.state)
      || !Number.isFinite(e.stop.requestedAt)))
    || (e.result !== undefined && (!parseResultEnvelope(e.result) || e.result.attempt !== e.attempt
      || e.result.dispatchId !== e.dispatchId || e.result.runId !== e.runId))) throw new Error('execution 字段非法')
  if (e.finalizedAt !== undefined && (!Number.isFinite(e.finalizedAt) || !e.result || e.state !== 'finished')) throw new Error('execution finalization 字段非法')
  if (e.handoff) validateHandoff(e.handoff, e.handoff.permissions, e.handoff.createdAt)
  return e
}

export function executionMayBeRunning(task: TeamTask): boolean {
  return task.execution !== undefined && task.execution.state !== 'finished' && task.execution.stop?.state !== 'confirmed'
}

export function updateExecution(team: TeamState, taskId: string, dispatchId: string,
  change: (execution: TaskExecution) => TaskExecution): TeamState {
  const task = taskById(team, taskId)
  if (!task.execution || task.execution.dispatchId !== dispatchId || task.execution.attempt !== task.attempt) {
    throw new TeamError('执行身份已变化，拒绝旧执行更新', 'CONFLICT')
  }
  return { ...team, tasks: team.tasks.map(t => t.id === taskId ? { ...t, execution: change(task.execution!) } : t) }
}

/** Reentrant write of the exact stored result; never invokes a member. */
export function finalizeResult(team: TeamState, result: TaskResultEnvelope, now: number): TeamState {
  const task = taskById(team, result.taskId)
  if (team.id !== result.teamId || task.attempt !== result.attempt || task.assignee !== result.member
    || task.execution?.dispatchId !== result.dispatchId
    || (task.execution.runId !== undefined && task.execution.runId !== result.runId)) {
    throw new TeamError('结果信封与当前执行不匹配', 'CONFLICT')
  }
  if (!isFinalizedResult(team, result)) assertResultHandoff(team, result, now)
  if (task.execution.result && ['teamId', 'taskId', 'attempt', 'dispatchId', 'member', 'runId', 'ok', 'text', 'stopReason', 'diagnostic'].some(key => task.execution!.result![key as keyof TaskResultEnvelope] !== result[key as keyof TaskResultEnvelope])) {
    throw new TeamError('同一执行收到不同结果', 'CONFLICT')
  }
  let next = updateExecution(team, task.id, result.dispatchId, execution => ({ ...execution,
    runId: result.runId, state: 'finished', result, finalizedAt: execution.finalizedAt ?? now,
    ...(execution.stop ? { stop: { ...execution.stop, state: 'confirmed' } } : {}) }))
  // Cancellation stays cancelled; the result only proves that this execution ended.
  if (task.execution.stop || task.status === 'cancelled' || task.status === 'completed' || task.status === 'failed') return next
  next = result.ok
    ? completeTask(next, task.id, result.member, result.text, now, result.attempt, result.evidence)
    : failTask(next, task.id, result.member, result.text, now, result.attempt)
  return next
}

/** New dispatches persist their original source binding for replay and recovery. */
export function assertResultHandoff(team: TeamState, result: TaskResultEnvelope, now: number): void {
  const task = taskById(team, result.taskId)
  if (task.execution?.handoff && result.ok) {
    assertCurrentHandoff(task.execution.handoff, team, memberByName(team, result.member), now)
  }
}

/** Only the exact receipt atomically accepted by the board is historical. */
export function isFinalizedResult(team: TeamState, result: TaskResultEnvelope): boolean {
  const task = taskById(team, result.taskId), execution = task.execution
  return team.id === result.teamId && task.attempt === result.attempt && task.assignee === result.member
    && execution?.dispatchId === result.dispatchId && execution.runId === result.runId
    && execution.finalizedAt !== undefined && execution.state === 'finished'
    && JSON.stringify(execution.result) === JSON.stringify(result)
}
