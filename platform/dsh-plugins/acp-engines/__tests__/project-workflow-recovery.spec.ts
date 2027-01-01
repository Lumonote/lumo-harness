import { describe, expect, it } from 'vitest'
import { decodeProjectWorkflow, type ProjectTask, type ProjectWorkflow } from '../src/project-workflow-model.ts'
import { affectedTasks, automaticRepair, nextAttempt, planRecovery, taskWorkspaceId } from '../src/project-workflow-recovery.ts'

const at = '2027-01-01T10:00:00.000Z'
const session = '87654321-1234-1234-1234-123456789012'
const head = 'a'.repeat(40)
function task(id: string, dependsOn: string[] = []): ProjectTask {
  const taskId = 'task-' + id
  return { id, title: id, instruction: 'implement ' + id, roleId: 'dev', routingReason: 'matched', acceptanceCriteria: ['pass'],
    dependsOn, capabilities: [], state: 'completed', changes: { files: [], head, stat: '', status: '', diff: '', truncated: false },
    workspace: { runId: 'run', taskId, path: '/project/.git/lumo-workflows/run/' + taskId, branch: 'codex/lumo-run-' + taskId, baseCommit: head } }
}
function fixture(): ProjectWorkflow {
  return { id: 'demo', goal: 'example', state: 'failed', createdAt: at, updatedAt: at, reviewerId: 'review', maxParallel: 2,
    repository: { root: '/project', commonDir: '/project/.git', branch: 'main', baseCommit: head },
    rules: { digest: 'd'.repeat(64), files: [], warnings: [] },
    tasks: [task('e2e', ['ui']), task('ui', ['api']), { ...task('api'), sessionId: session }, task('api-r1')],
    sessionHistory: [session], checks: [{ id: 'test', command: 'npm', args: ['test'] }], results: [] }
}
const request = { action: 'repair', expected: at, reason: 'update API', taskIds: ['api'] }

describe('workflow recovery receipt integrity', () => {
  it('expands dependencies in arbitrary order and also accounts for any incomplete tasks', () => {
    const run = fixture()
    expect(affectedTasks(run.tasks, ['api', 'api'])).toEqual(['e2e', 'ui', 'api'])
    run.tasks[3]!.state = 'interrupted'
    expect(planRecovery(run, request).taskIds).toEqual(['e2e', 'ui', 'api', 'api-r1'])
    expect(planRecovery(run, { action: 'resume', expected: at }).taskIds).toEqual(['api-r1'])
  })

  it('retires the previous workspace and preserves unaffected task receipts across rounds', () => {
    const run = fixture()
    const next = nextAttempt(run, at, planRecovery(run, request))
    expect(run.tasks[2]!.state).toBe('completed')
    expect(next.tasks[2]).not.toHaveProperty('workspace')
    expect(next.reworks![0]!.prior[2]).toMatchObject({ taskId: 'api', sessionId: session, head })
    expect(decodeProjectWorkflow(next).tasks[3]).toEqual(run.tasks[3])
    expect(taskWorkspaceId(next, 'api')).toBe('r1-task-api')
    expect(taskWorkspaceId(next, 'api-r1')).toBe('task-api-r1')
    next.state = 'failed'
    const again = nextAttempt(next, at, planRecovery(next, request))
    expect(taskWorkspaceId(again, 'ui', 'deps')).toBe('r2-deps-ui')
    again.tasks[2] = run.tasks[2]!
    expect(() => decodeProjectWorkflow(again)).toThrow(/工作区/)
  })

  it('rejects a forged previous head, disconnected session or aliased helper', () => {
    const run = fixture()
    const next = nextAttempt(run, at, planRecovery(run, request))
    const prior = next.reworks![0]!.prior[2]!
    prior.head = 'other'
    expect(() => decodeProjectWorkflow(next)).toThrow(/返工/)
    prior.head = head
    next.sessionHistory = []
    expect(() => decodeProjectWorkflow(next)).toThrow(/会话/)
    run.assistance = [{ taskId: 'api', helperId: 'review', at, sessionId: session, question: 'question', answer: 'answer' }]
    expect(() => decodeProjectWorkflow(run)).toThrow(/协助/)
  })

  it('does not infer automatic rework from prose, a failed command or approval with unresolved findings', () => {
    const run = fixture()
    run.policy = { strictEvidence: true, autoRework: true, maxReworks: 1 }
    run.review = { summary: 'Fix api', findings: ['api needs work'], verdict: 'changes_requested', commit: head, roleId: 'review' }
    expect(automaticRepair(run)).toBeUndefined()
    run.review.criteria = [{ taskId: 'api', criterion: 1, passed: false, evidence: 'missing data', checkIds: ['test'] }]
    expect(automaticRepair(run)?.taskIds).toEqual(['e2e','ui','api'])
    run.review.verdict = 'approved'
    expect(automaticRepair(run)).toBeUndefined()
  })

  it('refuses stale, malformed, exhausted, merged, or redundant requests before mutation', () => {
    const run = fixture()
    for (const patch of [{ expected: 'stale' }, { taskIds: ['bad'] }, { taskIds: ['api', 'api'] }, { reason: ' ' }, { action: 'resume' }])
      expect(() => planRecovery(run, { ...request, ...patch })).toThrow()
    expect(() => planRecovery({ ...run, policy: { maxReworks: 0 } }, request)).toThrow(/上限/)
    expect(() => planRecovery({ ...run, group: { hostId: 'host', revision: 1, peers: [], merged: ['main'] } }, request)).toThrow(/合入/)
    expect(run).toEqual(fixture())
  })
})
