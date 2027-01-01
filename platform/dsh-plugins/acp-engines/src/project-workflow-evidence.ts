import type { ProjectCheckResult, ProjectTaskInput, ProjectWorkflow } from './project-workflow-model.ts'
import type { RoomRole } from './role-room-model.ts'

export interface CriterionEvidence {
  taskId: string
  /** One-based index into the task's ordered acceptanceCriteria. */
  criterion: number
  passed: boolean
  evidence: string
  checkIds: string[]
}

const repository = (input: { repositoryId?: string }) => input.repositoryId ?? 'main'

/** The caller binds results to the candidate commits. Only explicit, local receipts count. */
export function parseCriteria(value: unknown, tasks: ProjectTaskInput[], results: ProjectCheckResult[], strict: boolean): CriterionEvidence[] | undefined {
  if (value === undefined && !strict) return undefined
  const count = tasks.reduce((sum, task) => sum + task.acceptanceCriteria.length, 0)
  if (!Array.isArray(value) || value.length > count || (strict && (!count || value.length !== count))) {
    throw new Error('逐条验收证据数量无效，严格模式须覆盖全部验收条件')
  }
  const seen = new Set<string>()
  const criteria: CriterionEvidence[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null)
      || Object.keys(item).some(key => !['taskId', 'criterion', 'passed', 'evidence', 'checkIds'].includes(key))) {
      throw new Error('逐条验收证据格式无效')
    }
    const { taskId, criterion, passed, evidence, checkIds } = item
    const task = tasks.find(task => task.id === taskId)
    if (!task || !Number.isSafeInteger(criterion) || criterion < 1 || criterion > task.acceptanceCriteria.length) {
      throw new Error('逐条验收引用了未知任务或越界的验收条件')
    }
    const key = `${task.id}#${criterion}`
    if (seen.has(key)) throw new Error(`逐条验收重复引用 ${key}`)
    seen.add(key)
    if (typeof passed !== 'boolean' || typeof evidence !== 'string' || evidence.length > 800
      || !/[^\p{C}\s]/u.test(evidence) || evidence.includes('\0')) throw new Error(`${key} 缺少有效结论或具体验收证据`)
    if (!Array.isArray(checkIds) || !checkIds.length || checkIds.length > results.length || new Set(checkIds).size !== checkIds.length) {
      throw new Error(`${key} 需要关联不重复的实际验收命令`)
    }
    for (const id of checkIds) {
      const matches = results.filter(result => result.id === id)
      const result = matches[0]
      if (!result || matches.length !== 1 || repository(result) !== repository(task) || !['passed', 'failed'].includes(result.state)) {
        throw new Error(`${key} 只能关联同仓库已执行的验收命令`)
      }
      if (passed && (result.state !== 'passed' || result.exitCode !== 0)) throw new Error(`${key} 关联的验收命令未通过`)
    }
    criteria.push({ taskId, criterion, passed, evidence: evidence.trim(), checkIds: [...checkIds] })
  }
  return criteria
}

export function evidencePrompt(run: ProjectWorkflow): string {
  const tasks = run.tasks.map(task => ({ taskId: task.id, repository: repository(task), count: task.acceptanceCriteria.length }))
  const checks = run.results.filter(check => check.state !== 'cancelled').map(check => ({ id: check.id, repository: repository(check), state: check.state }))
  return [
    `请在结论 JSON 内${run.policy?.strictEvidence ? '务必' : '尽量'}增加 criteria 数组，为每个任务逐条给出验收证据。`,
    '每项格式为 {"taskId":"任务 ID","criterion":1,"passed":true,"evidence":"可复核的事实或缺陷","checkIds":["对应的实际命令 ID"]}。',
    'criterion 按任务内 acceptanceCriteria 顺序从 1 开始，不得重复。每项至少引用一条同仓已执行的相关命令，避免猜测。证据最多 800 字符，勿包含凭据、绝对路径或原始指令。',
    '只有事实和关联命令都支持通过才填 true。证据不足或条件不通过时填 false，并给出 changes_requested 和具体 findings。',
    `任务顺序和条件数量 ${JSON.stringify(tasks)}\n可引用命令 ${JSON.stringify(checks)}`,
  ].join('\n')
}

/** Keep these suggestions attributable. Dependency expansion belongs to the runner. */
export function suggestedRepairs(run: ProjectWorkflow): string[] {
  const targets = new Set(run.review?.criteria?.filter(item => !item.passed).map(item => item.taskId))
  for (const task of run.tasks) if (task.state === 'failed') targets.add(task.id)
  for (const result of run.results) {
    if (result.state !== 'failed') continue
    const owners = run.tasks.filter(task => repository(task) === repository(result))
    if (owners.length === 1) targets.add(owners[0]!.id)
  }
  if (run.conflicts?.length) {
    const conflicts = new Set(run.conflicts)
    const owners = new Map<string, ProjectWorkflow['tasks']>()
    for (const task of run.tasks) {
      for (const file of task.changes?.files ?? []) {
        if (conflicts.has(file)) owners.set(file, [...(owners.get(file) ?? []), task])
      }
    }
    for (const matches of owners.values()) {
      if (new Set(matches.map(repository)).size === 1) for (const task of matches) targets.add(task.id)
    }
  }
  return run.tasks.filter(task => targets.has(task.id)).map(task => task.id)
}

const taskState = { pending: '待执行', running: '执行中', completed: '已完成', failed: '失败', blocked: '受阻', interrupted: '已中断' }
const workflowState = {
  draft: '草稿', managed: '已移交', planning: '规划中', running: '执行中', validating: '验收中', reviewing: '评审中',
  ready: '待合并', merging: '合并中', merged: '已合并', failed: '失败', cancelled: '已取消', interrupted: '已中断',
}
const checkState = { passed: '通过', failed: '失败', cancelled: '已取消' }
const revision = (sha?: string) => sha?.slice(0, 12) ?? '暂无提交'

// Export only selected fields, never raw replies, prompts, commands, logs, diffs or workspaces.
// If a selected field resembles a credential or absolute path, suppress the entire field.
function escapeReportField(value: string, instructions: string[]): string {
  if (/(?:password|passwd|secret|api[_ -]?key|private[_ -]?key|authorization|bearer\s+|cookie|凭据|密码|密钥|令牌|(?:token|pwd)["']?\s*[:=：\s])/iu.test(value)
    || /(?:^|[^a-z0-9])(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|eyJ[A-Za-z0-9_-]+\.)[a-z0-9_-]+/iu.test(value)
    || /\\|(?:^|[^a-z0-9_])\/|:\/\//iu.test(value)
    || instructions.some(instruction => value.includes(instruction))) return '（敏感内容已省略）'
  return value.replace(/[\s\p{C}]+/gu, ' ').trim().replace(/[\\`*_[\]<>|&~#]/gu, '\\$&')
}

function usageText(usage: NonNullable<ProjectWorkflow['usage']>['byRole'][string]): string {
  const tokens = usage.turns > usage.unmetered ? `${usage.totalTokens} tokens` : '用量未知'
  const cost = usage.priced ? `$${usage.costUsd.toFixed(6)}（${usage.priced}/${usage.turns} 轮有报价）` : '费用未知'
  return `${usage.turns} 轮 · ${tokens} · ${usage.unmetered} 轮未计量 · ${cost}`
}

/** Local Markdown export. Historical receipts never establish the current candidate's status. */
export function deliveryReport(run: ProjectWorkflow, roles: RoomRole[]): string {
  const { review, usage, group } = run
  const instructions = [run.goal, ...roles.map(role => role.instruction), ...run.tasks.map(task => task.instruction)]
    .map(text => text.trim()).filter(text => text.length >= 6)
  const reportText = (value: string) => escapeReportField(value, instructions)
  const lines = [`# 项目交付报告 · ${reportText(run.id)}`, '', `流程状态 · ${workflowState[run.state]}`, '', '## 角色贡献']
  const roleIds = new Set([...run.tasks.map(task => task.roleId), run.reviewerId, ...(run.assistance ?? []).map(item => item.helperId), ...Object.keys(usage?.byRole ?? {})])
  for (const id of roleIds) {
    const role = roles.find(role => role.id === id)
    lines.push('', `### ${reportText(role?.name ?? id)}${role ? `（${reportText(id)}）` : ''}`)
    for (const task of run.tasks.filter(task => task.roleId === id)) {
      const changes = task.changes ? ` · ${task.changes.files.length} 个文件 · ${revision(task.changes.head)}` : ''
      lines.push(`- ${reportText(repository(task))} · ${reportText(task.id)} · ${reportText(task.title)} · ${taskState[task.state]}${changes}`)
    }
    if (id === run.reviewerId) lines.push(`- 独立评审 · ${!review ? '暂无结论' : review.verdict === 'approved' ? '通过' : '要求修改'}`)
    const help = run.assistance?.filter(item => item.helperId === id)
    if (help?.length) lines.push(`- 协助 ${help.length} 次 · ${[...new Set(help.map(item => reportText(item.taskId)))].join('、')}`)
    if (usage && Object.hasOwn(usage.byRole, id)) lines.push(`- ${usageText(usage.byRole[id]!)}`)
  }

  lines.push('', '## 验收证据', '', `${run.policy?.strictEvidence ? '严格验收' : '兼容验收'} · ${review ? reportText(review.summary) : '尚无独立评审结论'}`, '')
  const issues = (review?.findings ?? []).map(reportText)
  for (const task of run.tasks) {
    const id = reportText(task.id)
    if (task.state !== 'completed') issues.push(`任务 ${id} · ${taskState[task.state]}`)
    task.acceptanceCriteria.forEach((text, index) => {
      const item = review?.criteria?.find(item => item.taskId === task.id && item.criterion === index + 1)
      const key = `${id} #${index + 1}`
      const receipt = item ? `${item.passed ? '通过' : '未通过'} · ${reportText(item.evidence)} · ${item.checkIds.map(reportText).join('、')}` : '无逐条证据'
      lines.push(`- ${key} · ${reportText(text)} · ${receipt}`)
      if (item && !item.passed) issues.push(`${key} 未通过`)
    })
  }
  lines.push('', '### 验收命令', '')
  if (!run.checks.length) lines.push('尚未配置验收命令')
  for (const check of run.checks) {
    const result = run.results.find(result => result.id === check.id)
    const label = `${reportText(repository(check))} · ${reportText(check.id)}`
    const state = result ? checkState[result.state] : '未执行'
    lines.push(`- ${label} · ${state}${result ? ` · 退出码 ${result.exitCode ?? '未知'} · ${revision(result.commit)}` : ''}`)
    if (result?.state !== 'passed') issues.push(`验收命令 ${label} · ${state}`)
  }

  lines.push('', '## 遗留问题与冲突', '')
  if (!review) issues.push('独立评审尚未完成')
  else if (review.verdict === 'changes_requested') issues.push('独立评审要求修改')
  for (const file of run.conflicts ?? []) issues.push(`合并冲突 · ${reportText(file)}`)
  if (run.error) issues.push('流程出现错误，详情请在本地查看')
  if (issues.length) lines.push(...issues.map(issue => `- ${issue}`))
  else lines.push('暂无已记录的遗留问题或冲突')
  if (run.reworks?.length) {
    lines.push('', '### 返工记录', '')
    const modes = { resume: '恢复', repair: '定向修复', auto: '自动修复' }
    for (const item of run.reworks) lines.push(`- ${modes[item.mode]} · ${item.taskIds.map(reportText).join('、')}`)
  }

  lines.push('', '## 用量与费用', '', usage ? `耗时 ${(usage.elapsedMs / 1000).toFixed(1)} 秒 · ${usageText(usage)}` : '用量与费用未知')
  lines.push('', '## 合并情况', '')
  for (const { id, commit } of [{ id: 'main', commit: run.commit }, ...(group?.peers ?? [])]) {
    const merged = group ? group.merged.includes(id) : run.state === 'merged'
    lines.push(`- ${reportText(id)} · ${revision(commit)} · ${merged ? '已合并' : '未合并'}`)
  }
  return lines.join('\n') + '\n'
}
