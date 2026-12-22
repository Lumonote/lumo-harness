import { useEffect, useRef, useState } from 'react'
import type { WorktreeResult } from '../../../../shared/seam-contracts/worktree-lease.ts'
import { diffHunks } from './diff-hunks.ts'
import { leaseSnapshot, WorktreeEvidence } from './worktree-evidence.tsx'
import './diff-review.css'
type Request = <T>(path: string, init?: RequestInit) => Promise<T>
export function WorktreeReviewPanel({ request, session, taskID, runID, archived }: { request: Request; session: string; taskID?: string; runID?: string; archived?(): void }) {
  const [results, setResults] = useState<WorktreeResult[]>([]), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(''), epoch = useRef(0), pending = useRef(false)
  const base = `/lumo/api/worktree-review?session=${encodeURIComponent(session)}`
  useEffect(() => {
    const current = ++epoch.current
    setResults([]); setError(''); setNotice(''); setBusy(''); pending.current = false
    void request<{session_ref: string; results: WorktreeResult[]}>(base).then(value => {
      if (current !== epoch.current) return
      if (value.session_ref !== session || !Array.isArray(value.results) || value.results.length > 100
        || value.results.some(row => row.version !== 1 || !/^[a-f0-9]{64}$/u.test(row.digest) || !Array.isArray(row.files) || row.files.length > 64
          || row.lease.taskId !== session && row.lease.origin?.sessionId !== session && row.lease.origin?.parentSessionId !== session)) throw new Error('成果会话或版本不一致')
      setResults(value.results)
    }).catch(reason => { if (current === epoch.current) setError(reason instanceof Error ? reason.message : String(reason)) })
    return () => { epoch.current++ }
  }, [request, session])
  async function archive(result: WorktreeResult) {
    if (!taskID || !runID || pending.current) return
    const current = epoch.current
    pending.current = true; setBusy(result.digest); setError(''); setNotice('')
    try {
      const proposal = await request<{kind: string; result: WorktreeResult}>(`${base}&digest=${result.digest}`)
      if (current !== epoch.current) return
      if (proposal.kind !== 'lumo-worktree-proposal-v1' || proposal.result.digest !== result.digest) throw new Error('提案版本不一致')
      await request(`/lumo/api/tasks/${encodeURIComponent(taskID)}/runs/${encodeURIComponent(runID)}/artifacts`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Lumo-File-Name': `worktree-proposal-${result.digest.slice(0, 16)}.json` }, body: JSON.stringify(proposal) })
      if (current === epoch.current) { setNotice('已归档为任务产物。可在持久化产物中下载或发布提案草稿；源代码仍需独立审核。'); archived?.() }
    } catch (reason) { if (current === epoch.current) setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { if (current === epoch.current) { pending.current = false; setBusy('') } }
  }
  return <section className="lumo-diff-review" aria-label="工作区成果"><header><h3>工作区成果</h3><p>保存整次执行的基线、分支、提交和文件快照。未提交内容会保留在原工作区。</p></header>
    {error ? <p role="alert">{error}</p> : null}{notice ? <p role="status">{notice}</p> : null}
    {!results.length && !error ? <p>暂无已收集的工作区成果。运行结束后收集；当前节点只展示自身授权项目的记录。</p> : null}
    {results.map(result => <details key={result.digest} className="lumo-diff-entry" open={results.length === 1}><summary><b>{result.lease.branch}</b><span>{result.files.length} 个文件 · {result.dirty ? '含未提交改动' : '已提交 / 无未提交改动'}</span></summary>
      <p className="lumo-diff-source">任务 {result.lease.taskId} · {result.lease.origin?.engine ?? '未知引擎'}{result.lease.origin?.adapterId ? ` / ${result.lease.origin.adapterId}` : ''} · 基线 {result.lease.revision.slice(0, 12)} → 提交 {result.head.slice(0, 12)} · 版本 {result.digest.slice(0, 12)}</p>
      <p>成果归因范围：整次执行。{result.lease.origin?.modelId === 'adapter-managed' ? '模型由外部引擎管理，此处不推断具体模型。' : `请求模型：${result.lease.origin?.modelId ?? '未记录'}。`}</p>
      <WorktreeEvidence snapshot={leaseSnapshot(result)}/>
      {result.omitted.length ? <p role="status">以下文件未纳入快照，请另行审阅：{result.omitted.map(row => `${row.file}（${row.reason}）`).join('、')}</p> : null}
      {result.files.map(file => <details key={file.file}><summary>{file.file}</summary><div className="lumo-diff-scroll"><pre>{diffHunks(file.before, file.after).map(hunk => `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@\n` + hunk.lines.map(row => `${row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : ' '}${row.text}`).join('\n')).join('\n')}</pre></div></details>)}
      {taskID && runID ? <button type="button" className="lumo-button lumo-secondary" disabled={!!busy} onClick={() => void archive(result)}>{busy === result.digest ? '归档中…' : '归档当前版本为任务提案'}</button> : null}
    </details>)}
  </section>
}
