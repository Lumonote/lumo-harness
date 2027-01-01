import type { ProjectTask, ProjectWorkflow } from './project-workflow-model.ts'

export interface WorkflowRework {
  at: string; taskIds: string[]; reason: string; mode: 'resume' | 'repair' | 'auto'
  prior: Array<{ taskId: string; head?: string; path?: string; sessionId?: string; error?: string }>
}
export interface WorkflowHelp {
  taskId: string; helperId: string; question: string; answer: string; at: string; sessionId: string
}
export type RecoveryPlan = Pick<WorkflowRework, 'taskIds' | 'reason' | 'mode'>

/** Dependencies can cross repository boundaries and are not necessarily in topological order. */
export function affectedTasks(tasks: ProjectTask[], ids: string[]): string[] {
  const affected = new Set(ids)
  let before: number
  do {
    before = affected.size
    for (const task of tasks) if (task.dependsOn.some(dep => affected.has(dep))) affected.add(task.id)
  } while (affected.size !== before)
  return tasks.filter(task => affected.has(task.id)).map(task => task.id)
}

export function taskWorkspaceId(run: { reworks?: ProjectWorkflow['reworks'] }, id: string, type: 'task' | 'deps' = 'task'): string {
  const index = run.reworks?.findLastIndex(item => item.taskIds.includes(id)) ?? -1
  return (index === -1 ? '' : 'r' + (index + 1) + '-') + type + '-' + id
}

export function planRecovery(run: ProjectWorkflow, input: { action?: string; expected?: string; taskIds?: unknown; reason?: unknown }): RecoveryPlan {
  if (input.expected !== run.updatedAt) throw new Error('流程已变化，请刷新后重新确认')
  if (!['failed', 'cancelled', 'interrupted'].includes(run.state) || run.group?.merged.length || run.mergedAt || run.handoff)
    throw new Error('仅未合入且失败、停止或中断的流程可恢复或返工')
  if (!run.checks.length) throw new Error('请先配置至少一条实际验收命令')
  if ((run.reworks?.length ?? 0) >= (run.policy?.maxReworks ?? 2)) throw new Error('已达返工次数上限，请沿用配置创建新流程')
  const unfinished = run.tasks.filter(t => t.state !== 'completed').map(t => t.id)
  if (input.action === 'resume') {
    if (!unfinished.length) throw new Error('实现任务已全部完成，请重新验收或选择任务返工')
    return { mode: 'resume', reason: '恢复未完成的任务', taskIds: affectedTasks(run.tasks, unfinished) }
  }
  const ids = input.taskIds
  if (input.action !== 'repair' || !Array.isArray(ids) || !ids.length || ids.length > run.tasks.length ||
      ids.some(id => !run.tasks.some(t => t.id === id)) || new Set(ids).size !== ids.length) throw new Error('请选择有效且不重复的返工任务')
  if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 2000) throw new Error('请填写 1–2000 字的返工原因')
  return { mode: 'repair', reason: input.reason.trim(), taskIds: affectedTasks(run.tasks, [...ids, ...unfinished]) }
}

export function automaticRepair(run: ProjectWorkflow): RecoveryPlan | undefined {
  if (!run.policy?.autoRework || !run.policy.strictEvidence || run.review?.verdict !== 'changes_requested') return
  const failed = run.review.criteria?.filter(c => !c.passed)
  if (!failed?.length) return
  if ((run.reworks?.length ?? 0) >= (run.policy.maxReworks ?? 2)) throw new Error('独立评审仍未通过，已达自动返工次数上限')
  const reason = [...failed.map(c => c.taskId + '#' + c.criterion + ' ' + c.evidence), ...run.review.findings, run.review.summary].join('\n').slice(0, 2000)
  return { mode: 'auto', taskIds: affectedTasks(run.tasks, failed.map(c => c.taskId)), reason }
}

/** Prepare a single atomic replacement. Validation and durable storage precede new work. */
export function nextAttempt(run: ProjectWorkflow, at: string, plan?: RecoveryPlan): ProjectWorkflow {
  const next = structuredClone(run)
  next.previousEvidence = [...(next.previousEvidence ?? []), { savedAt: at, results: next.results,
    ...(next.group ? { peerCommits: next.group.peers.map(peer => peer.commit ?? null) } : {}),
    ...(next.commit ? { commit: next.commit } : {}), ...(next.review ? { review: next.review } : {}),
    ...(next.reviewReply ? { reviewReply: next.reviewReply } : {}), ...(next.error ? { error: next.error } : {}) }]
  delete next.review; delete next.reviewReply; delete next.error; delete next.reviewWorkspace; delete next.reviewSessionId
  next.results = []
  if (!plan) return next
  const affected = next.tasks.filter(t => plan.taskIds.includes(t.id))
  const prior = affected.map(t => ({ taskId: t.id, ...(t.changes ? { head: t.changes.head } : {}), ...(t.workspace ? { path: t.workspace.path } : {}),
    ...(t.sessionId ? { sessionId: t.sessionId } : {}), ...(t.error ? { error: t.error } : {}) }))
  next.reworks = [...(next.reworks ?? []), { ...plan, prior, at }]
  for (const task of affected) {
    task.state = 'pending'
    delete task.changes; delete task.workspace; delete task.preparation; delete task.error; delete task.reply; delete task.sessionId
  }
  delete next.conflicts; delete next.integration; delete next.commit
  for (const peer of next.group?.peers ?? []) { delete peer.integration; delete peer.commit }
  next.state = 'running'
  return next
}
