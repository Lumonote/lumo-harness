import { projectCandidate, repositoryEntries, type ProjectWorkflow } from '../../../acp-engines/src/project-workflow-model.ts'

/** Only the current run's initial, version-matched command result is counted.
 * Duration includes manual waiting and failed checks. Local measurements do not grant approval. */
export function firstCheck(run: ProjectWorkflow) {
  const start = Date.parse(run.createdAt)
  const repos = repositoryEntries(run)
  if (!Number.isFinite(start) || repos.some(({entry}) => !entry.commit)) return
  const candidate = projectCandidate(run)
  let first: { ms: number; passed: boolean } | undefined
  for (const check of run.results) {
    const target = repos.find(({id}) => id === (check.repositoryId ?? 'main'))
    if (!target || target.entry.commit !== check.commit || check.candidate !== candidate ||
        !run.checks.some(c => c.id === check.id && c.repositoryId === check.repositoryId && c.command === check.command &&
          JSON.stringify(c.args) === JSON.stringify(check.args))) continue
    const from = Date.parse(check.startedAt), end = Date.parse(check.finishedAt)
    if (check.state === 'cancelled' || check.exitCode == null || !(from >= start && end >= from)) continue
    if (!first || end - start < first.ms) first = { ms: end - start, passed: check.state === 'passed' && check.exitCode === 0 }
  }
  return first
}

export function WorkflowTiming({ run, runs }: { run: ProjectWorkflow; runs: ProjectWorkflow[] }) {
  const visible = runs.filter(item => !item.handoff && item.state !== 'draft' &&
    item.repository.root === run.repository.root && item.group?.hostId === run.group?.hostId &&
    item.group?.revision === run.group?.revision && JSON.stringify(item.group?.peers.map(p=>p.id)) === JSON.stringify(run.group?.peers.map(p=>p.id)))
  if (!visible.length) return null
  const current = firstCheck(run)
  const results = visible.flatMap(item => firstCheck(item) ?? []).sort((a,b)=>a.ms-b.ms)
  const q = (n: number) => results[Math.ceil(results.length*n)-1]!.ms
  return <details className="lumo-workflow-section">
    <summary>流程创建至首个本地检查结果 · {current ? current.ms + ' ms' : '暂无有效记录'}</summary>
    <p>同仓库配置的可见流程 {visible.length} 次，已取得结果 {results.length} 次，其中首项失败 {results.filter(item=>!item.passed).length} 次，待确认或缺少记录 {visible.length-results.length} 次。</p>
    {results.length >= 20 ? <p>P50 {q(.5)} ms · P95 {q(.95)} ms</p> : <p>取得 20 次结果后显示分位数。</p>}
    <small>含人工等待。只统计当前候选、已退出的本地检查命令，外部 CI 与业务验收另行核对。不同任务的耗时仅供排查。</small>
  </details>
}
