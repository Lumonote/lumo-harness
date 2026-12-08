import { useEffect, useRef, useState, type FormEvent } from 'react'
import { parseAttributedDiff, type DiffReviewEntry } from '../../../../shared/seam-contracts/diff-attribution.ts'
import './diff-review.css'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
export interface DiffLine { kind: 'context' | 'removed' | 'added'; oldLine?: number; newLine?: number; text: string }
/** A bounded, deterministic hunk. Unchanged prefix/suffix are collapsed; every
 * changed line keeps its original/new line number and enclosing attribution. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before === '' ? [] : before.split('\n'), b = after === '' ? [] : after.split('\n')
  let start = 0, end = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  while (end < a.length - start && end < b.length - start && a[a.length - end - 1] === b[b.length - end - 1]) end++
  const rows: DiffLine[] = []
  for (let i = Math.max(0, start - 3); i < start; i++) rows.push({ kind: 'context', oldLine: i + 1, newLine: i + 1, text: a[i]! })
  for (let i = start; i < a.length - end; i++) rows.push({ kind: 'removed', oldLine: i + 1, text: a[i]! })
  for (let i = start; i < b.length - end; i++) rows.push({ kind: 'added', newLine: i + 1, text: b[i]! })
  for (let i = 0; i < Math.min(end, 3); i++) rows.push({ kind: 'context', oldLine: a.length - end + i + 1, newLine: b.length - end + i + 1, text: b[b.length - end + i]! })
  return rows
}
export function DiffReviewPanel({ request }: { request: Request }) {
  const [session, setSession] = useState(''), [entries, setEntries] = useState<DiffReviewEntry[] | null>(null)
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const epoch = useRef(0)
  useEffect(() => () => { epoch.current++ }, [])
  async function load(event: FormEvent) {
    event.preventDefault()
    const ref = session.trim(), current = ++epoch.current
    setBusy(true); setError(''); setEntries(null)
    try {
      const result = await request<{ session_ref: string; entries: DiffReviewEntry[] }>(`/lumo/api/diff-review?session=${encodeURIComponent(ref)}`)
      if (current !== epoch.current) return
      if (result.session_ref !== ref || !Array.isArray(result.entries) || result.entries.length > 200) throw new Error('变更记录与当前会话不一致')
      const rows = result.entries.map(row => {
        const parsed = parseAttributedDiff(row)
        if (parsed.session_id !== ref || !Number.isSafeInteger(row.seq) || row.seq < 0 || !Number.isFinite(row.time)) throw new Error('变更记录归因无效')
        return { ...parsed, seq: row.seq, time: row.time }
      })
      setEntries(rows)
    } catch (reason) { if (current === epoch.current) setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { if (current === epoch.current) setBusy(false) }
  }
  return <section className="lumo-diff-review" aria-label="代码变更审阅">
    <header><h3>代码变更审阅</h3><p>查看会话中编辑工具产生的代码变更，以及对应的 Agent 和模型。</p></header>
    <form className="lumo-inline-form" onSubmit={event => void load(event)}>
      <label><span>会话 ID</span><input aria-label="变更审阅会话 ID" value={session} required maxLength={200} onChange={event => { epoch.current++; setSession(event.target.value); setEntries(null); setError(''); setBusy(false) }} placeholder="输入任务的会话 ID" /></label>
      <button className="lumo-button lumo-secondary" disabled={busy || !session.trim()}>{busy ? '正在读取…' : '读取变更'}</button>
    </form>
    {error ? <p role="alert">{error}</p> : null}
    {entries?.length === 0 ? <p role="status">此会话暂无可审阅的编辑记录。仅记录功能启用后的受支持文件编辑，终端命令和外部引擎改动不在此视图中。</p> : null}
    {entries?.map(entry => <details className="lumo-diff-entry" key={`${entry.seq}:${entry.call_id}`} open={entries.length === 1}>
      <summary><b>{entry.file}</b><span>{entry.agent_id} · {entry.provider_id}/{entry.model_id}</span></summary>
      <p className="lumo-diff-source">会话 {entry.session_id} · 工具 {entry.tool} · 调用 {entry.call_id} · 记录 {entry.seq}</p>
      <div className="lumo-diff-scroll"><table aria-label={`${entry.file} 代码变更`}><thead><tr><th>原行</th><th>新行</th><th>变更</th></tr></thead><tbody>{diffLines(entry.before, entry.after).map((line, i) => <tr className={`lumo-diff-${line.kind}`} key={i} title={`Agent ${entry.agent_id} · ${entry.model_id} · ${entry.session_id}`}><td>{line.oldLine ?? ''}</td><td>{line.newLine ?? ''}</td><td><code>{line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' '}{line.text}</code></td></tr>)}</tbody></table></div>
    </details>)}
    {entries?.length === 200 ? <p>当前显示最近 200 条编辑记录。</p> : null}
  </section>
}
