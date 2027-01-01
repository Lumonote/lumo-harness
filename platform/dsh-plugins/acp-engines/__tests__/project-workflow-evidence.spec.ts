import { describe, expect, it } from 'vitest'
import { deliveryReport, evidencePrompt, parseCriteria, suggestedRepairs, type CriterionEvidence } from '../src/project-workflow-evidence.ts'
import type { ProjectCheckResult, ProjectTask, ProjectWorkflow } from '../src/project-workflow-model.ts'
import type { RoomRole } from '../src/role-room-model.ts'

const sha = 'a'.repeat(40), then = '2026-01-01T00:00:00Z'
const task = (id: string, repositoryId?: string): ProjectTask => ({
  id, repositoryId, title: '保存设置', instruction: 'private instruction', dependsOn: [], capabilities: [], acceptanceCriteria: ['保存后可恢复'],
  roleId: 'developer', routingReason: 'private routing', state: 'completed', reply: 'private reply',
  changes: { head: sha, status: '', stat: '', diff: 'private diff', files: [`src/${id}.ts`], truncated: false },
})
const check = (id: string, repositoryId?: string): ProjectCheckResult => ({
  id, repositoryId, command: 'private executable', args: ['private flags'], commit: sha, output: 'private log',
  state: 'passed', exitCode: 0, truncated: false, startedAt: then, finishedAt: then,
})
const receipt = (taskId = 'settings', id = 'unit'): CriterionEvidence => ({
  taskId, criterion: 1, passed: true, evidence: '重启后读取到保存值', checkIds: [id],
})
const roles: RoomRole[] = [
  { id: 'developer', name: '开发', engineId: 'engine', instruction: 'private role' },
  { id: 'helper', name: '协作者', engineId: 'engine', instruction: 'private help' },
  { id: 'reviewer', name: '质量', engineId: 'engine', instruction: 'private review' },
]
function workflow(): ProjectWorkflow {
  const repository = { root: '/Users/private/repo', commonDir: '/Users/private/repo/.git', baseCommit: sha, branch: 'main' }
  const rules = { digest: sha, files: [], warnings: [] }
  return {
    id: 'delivery', goal: 'private goal', createdAt: then, updatedAt: then, state: 'ready', repository, rules, reviewerId: 'reviewer',
    tasks: [task('settings'), task('api', 'backend')], maxParallel: 2, commit: sha,
    checks: [check('unit'), check('integration', 'backend')], results: [check('unit'), check('integration', 'backend')],
    group: { hostId: 'private host', revision: 1, peers: [{ id: 'backend', repository, rules, commit: 'b'.repeat(40) }], merged: [] },
    review: { verdict: 'approved', commit: sha, roleId: 'reviewer', summary: '复核完成', findings: [], criteria: [receipt(), receipt('api', 'integration')] },
    reviewReply: 'private details',
  }
}

describe('criterion evidence', () => {
  const taskList = [{ ...task('settings'), acceptanceCriteria: ['a', 'b'] }, task('api', 'backend')]
  const results = [check('unit'), check('integration', 'backend')]
  const rows = [receipt(), { ...receipt(), criterion: 2, passed: false }, receipt('api', 'integration')]

  it('accepts unordered, explicit coverage with independent failures and clones the evidence', () => {
    const data = [{ ...rows[2], evidence: ' ok ' }, rows[0], rows[1]]
    const parsed = parseCriteria(data, taskList, results, true)!
    expect(parsed.map(row => row.passed)).toEqual([true, true, false])
    expect(parsed[0].evidence).toBe('ok')
    expect(parsed[0].checkIds).not.toBe(data[0].checkIds)
  })

  it('retains legacy reviews and partial evidence only outside strict mode', () => {
    expect(parseCriteria(undefined, taskList, results, false)).toBeUndefined()
    expect(parseCriteria([receipt()], taskList, results, false)).toEqual([receipt()])
    for (const input of [undefined, [], [receipt()], [rows[0], rows[1], rows[1]], [...rows, receipt()]]) {
      expect(() => parseCriteria(input, taskList, results, true)).toThrow()
    }
  })

  it.each([
    null, false, {}, [null], [Object.create(receipt())], [{ ...receipt(), unknown: true }], [{ ...receipt(), taskId: 'missing' }],
    ...[0, -1, 1.5, 3, '1'].map(criterion => [{ ...receipt(), criterion }]),
    ...[undefined, '  ', '\u200b', '\0test', 'x'.repeat(801), false].map(evidence => [{ ...receipt(), evidence }]),
    ...[undefined, [], ['unit', 'unit'], ['missing'], ['integration'], ['unit', 'integration']].map(checkIds => [{ ...receipt(), checkIds }]),
    [{ ...receipt(), passed: 1 }], [receipt(), receipt()],
  ].map(input => ({ input })))('rejects malformed or unbound evidence even in compatibility mode ($input)', ({ input }) => {
    expect(() => parseCriteria(input, taskList, results, false)).toThrow()
  })

  it('rejects invalid, cancelled or ambiguous receipts, and claims of success on failed checks', () => {
    const failed: ProjectCheckResult = { ...check('unit'), state: 'failed', exitCode: 1 }
    const rejected = [{ ...receipt(), passed: false }]
    expect(parseCriteria(rejected, [task('settings')], [failed], true)).toEqual(rejected)
    expect(() => parseCriteria([receipt()], taskList, [failed], false)).toThrow()
    expect(() => parseCriteria([receipt()], taskList, [{ ...check('unit'), exitCode: 1 }], false)).toThrow()
    expect(() => parseCriteria(rejected, taskList, [{ ...failed, state: 'cancelled' }], false)).toThrow()
    expect(() => parseCriteria(rejected, taskList, [failed, failed], false)).toThrow()
  })

  it('prompts with explicit ordered task and receipt IDs, not commands or planned checks', () => {
    const run = workflow()
    run.policy = { strictEvidence: true }
    run.results.push({ ...check('aborted'), state: 'cancelled' })
    run.checks.push(check('future'))
    const prompt = evidencePrompt(run)
    expect(prompt).toContain('务必')
    expect(prompt).toContain('"taskId":"settings","repository":"main","count":1')
    expect(prompt).toContain('"id":"integration","repository":"backend"')
    expect(prompt).not.toMatch(/private|aborted|future/)
  })
})

describe('repair suggestions', () => {
  it('keeps task order, deduplicates and skips dependent, interrupted and merely unreviewed tasks', () => {
    const run = workflow()
    run.tasks.push({ ...task('dependent'), dependsOn: ['settings'], state: 'blocked' }, { ...task('stopped'), state: 'interrupted' })
    run.tasks[0].state = 'failed'
    run.review!.criteria = [{ ...receipt('api', 'integration'), passed: false }, { ...receipt(), passed: false }]
    expect(suggestedRepairs(run)).toEqual(['settings', 'api'])
  })

  it('does not use free text or infer responsibility for ambiguous failed or cancelled checks', () => {
    const run = workflow()
    run.tasks.push(task('editor'))
    run.review = { ...run.review!, verdict: 'changes_requested', findings: ['settings needs work'] }
    run.results[0].state = 'failed'
    run.results[1].state = 'cancelled'
    expect(suggestedRepairs(run)).toEqual([])
    run.results[1].state = 'failed'
    expect(suggestedRepairs(run)).toEqual(['api'])
  })

  it('matches exact changed paths, avoiding duplicate names across repositories', () => {
    const run = workflow()
    run.conflicts = ['src/settings.ts', 'api.ts']
    expect(suggestedRepairs(run)).toEqual(['settings'])
    run.tasks[1].changes!.files.push('src/settings.ts')
    expect(suggestedRepairs(run)).toEqual([])
    run.tasks[1].repositoryId = undefined
    expect(suggestedRepairs(run)).toEqual(['settings', 'api'])
  })
})

describe('delivery report', () => {
  it('includes roles, explicit evidence, outstanding issues, partial charges and partial merges', () => {
    const run = workflow()
    run.state = 'failed'
    run.group!.merged.push('main')
    run.conflicts = ['src/settings.ts']
    run.error = 'private error'
    run.assistance = [{ taskId: 'settings', helperId: 'helper', question: 'private question', answer: 'private answer', at: then, sessionId: 'private session' }]
    run.reworks = [{ at: then, mode: 'auto', taskIds: ['settings'], prior: [{ taskId: 'settings', path: '/tmp/private' }], reason: 'private reason' }]
    run.review = { ...run.review!, verdict: 'changes_requested', findings: ['仍需验证空值'], criteria: [receipt(), { ...receipt('api', 'integration'), passed: false }] }
    const totals = { turns: 2, totalTokens: 730, unmetered: 1, costUsd: 0.012, priced: 1 }
    run.usage = { ...totals, elapsedMs: 1200, byRole: { developer: totals } }
    const before = structuredClone(run)
    const report = deliveryReport(run, roles)
    for (const part of ['开发', '协作者', '协助 1 次', '独立评审 · 要求修改', '自动修复 · settings', '仍需验证空值', '合并冲突 · src/settings.ts',
      '重启后读取到保存值 · unit', 'api #1 未通过', '730 tokens', '1 轮未计量', '$0.012', '1/2 轮有报价', '1.2 秒',
      'main · aaaaaaaaaaaa · 已合并', 'backend · bbbbbbbbbbbb · 未合并']) expect(report).toContain(part)
    expect(report).not.toContain('private')
    expect(run).toEqual(before)
  })

  it('never promotes history to current evidence or claims free usage on unmetered records', () => {
    const run = workflow()
    run.previousEvidence = [{ savedAt: then, results: run.results, review: run.review }]
    delete run.review!.criteria
    run.previousEvidence[0].review = { ...run.review!, criteria: [receipt()] }
    const report = deliveryReport(run, [])
    expect(report).toContain('无逐条证据')
    expect(report).toContain('用量与费用未知')
    expect(report).not.toMatch(/重启后读取到保存值|\$0/)
    delete run.review
    run.results = []
    expect(deliveryReport(run, [])).toContain('独立评审尚未完成')
    expect(deliveryReport(run, [])).toContain('未执行')
  })

  it('omits credentials, absolute paths and active Markdown from user-supplied details', () => {
    const run = workflow()
    run.id = 'task-123'
    run.tasks[0].title = 'API_KEY=private'
    run.tasks[0].acceptanceCriteria = ['校验 /Users/private/config.json']
    run.review!.summary = 'Bearer private'
    run.review!.criteria![1].evidence = 'C:\\Users\\private'
    run.review!.findings = ['token: private', 'https://private@host', 'sk-private', 'Copied private instruction', '<script>\n# title\n![tracking](url)']
    const report = deliveryReport(run, [...roles.slice(1), { ...roles[0], name: 'password=private' }])
    expect(report).not.toMatch(/private|<script>|\n# title|!\[tracking\]/)
    expect(report).toContain('task-123')
    expect(report).toContain('敏感内容已省略')
  })
})
