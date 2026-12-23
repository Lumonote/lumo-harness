import { useEffect, useMemo, useRef, useState } from 'react'
import { parseAttributedDiff, type DiffComment, type DiffReviewEntry } from '../../../../shared/seam-contracts/diff-attribution.ts'
import { DiffEntry } from './diff-table.tsx'
export { diffLines, diffHunks, type DiffLine } from './diff-hunks.ts'
import { DiffComments } from './diff-comments.tsx'
import { DiffCommentItem, validResolution } from './diff-comment-item.tsx'
import './diff-review.css'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
const binding = (seq: number, row: DiffComment | DiffReviewEntry) => JSON.stringify({ seq, call: row.call_id, file: row.file, digest: row.version_digest })
export function DiffReviewPanel({ request, initialSession = '' }: { request: Request; initialSession?: string }) {
  const [session, setSession] = useState(initialSession), [entries, setEntries] = useState<DiffReviewEntry[] | null>(null)
  const [comments, setComments] = useState<DiffComment[]>([]), [canComment, setCanComment] = useState(false)
  const [stateEnabled, setStateEnabled] = useState(false), [commentFilter, setCommentFilter] = useState('all')
  const [file, setFile] = useState(''), [call, setCall] = useState('')
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const pending = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => pending.current?.abort(), [])
  async function load(ref = session.trim()) {
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    setBusy(true); setError(''); setEntries(null); setComments([]); setCanComment(false); setStateEnabled(false); setFile(''); setCall('')
    try {
      const result = await request<{ session_ref: string; entries: DiffReviewEntry[]; comments?: DiffComment[]; comments_enabled?: boolean; comment_state_enabled?: boolean }>(`/lumo/api/diff-review?session=${encodeURIComponent(ref)}`, { signal: controller.signal })
      if (controller.signal.aborted) return
      if (result.session_ref !== ref || !Array.isArray(result.entries) || result.entries.length > 200) throw new Error('变更记录与当前会话不一致')
      const rows = result.entries.map(row => {
        const parsed = parseAttributedDiff(row)
        if (parsed.session_id !== ref || !Number.isSafeInteger(row.seq) || row.seq < 0 || !Number.isFinite(row.time)
          || row.version_digest !== undefined && !/^[a-f0-9]{64}$/u.test(row.version_digest)) throw new Error('变更记录归因无效')
        return { ...parsed, seq: row.seq, time: row.time, ...(row.version_digest ? { version_digest: row.version_digest } : {}) }
      })
      const saved = result.comments ?? []
      if (!Array.isArray(saved) || saved.length > 1000 || saved.some(row => row.session_id !== ref || typeof row.text !== 'string' || row.text.length > 4000
        || row.resolution !== undefined && !validResolution(row.resolution))) throw new Error('评论归属或处理状态无效')
      setEntries(rows); setComments(saved); setCanComment(result.comments_enabled === true); setStateEnabled(result.comment_state_enabled === true)
    } catch (reason) { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { if (!controller.signal.aborted) setBusy(false) }
  }
  useEffect(() => { setSession(initialSession); if (initialSession) void load(initialSession); else { pending.current?.abort(); setEntries(null); setComments([]); setBusy(false); setError('') } }, [initialSession, request])
  const filtered = entries?.filter(row => (!file || row.file === file) && (!call || row.call_id === call))
  const matches = (row: DiffComment) => commentFilter === 'all' || (row.resolution?.status ?? 'open') === commentFilter
  const { byEntry, orphaned } = useMemo(() => {
    const byEntry = new Map<string, DiffComment[]>()
    for (const row of entries ?? []) byEntry.set(binding(row.seq, row), [])
    const orphaned: DiffComment[] = []
    for (const row of comments) (byEntry.get(binding(row.entry_seq, row)) ?? orphaned).push(row)
    return { byEntry, orphaned }
  }, [entries, comments])
  const unresolved = comments.filter(row => row.resolution?.status !== 'resolved').length
  return <section className="lumo-diff-review" aria-label="代码变更审阅">
    <header><h3>代码变更审阅</h3><p>按文件和调用核对变更；评论绑定文件内容、调用和归因版本。</p></header>
    <form className="lumo-inline-form" onSubmit={event => { event.preventDefault(); void load() }}>
      <label><span>会话 ID</span><input aria-label="变更审阅会话 ID" value={session} required maxLength={200} onChange={event => { pending.current?.abort(); setSession(event.target.value); setEntries(null); setComments([]); setError(''); setBusy(false) }} placeholder="输入任务的会话 ID" /></label>
      <button className="lumo-button lumo-secondary" disabled={busy || !session.trim()}>{busy ? '正在读取…' : '读取变更'}</button>
    </form>
    {error ? <p role="alert">{error}</p> : null}
    {comments.length ? <div className="lumo-diff-filters"><label>评论状态<select aria-label="按评论状态筛选" value={commentFilter} onChange={event => setCommentFilter(event.target.value)}><option value="all">全部评论</option><option value="open">待处理</option><option value="resolved">已处理</option></select></label><span>{unresolved} 条待处理 · {comments.length - unresolved} 条已处理</span></div> : null}
    {entries?.length ? <div className="lumo-diff-filters"><label>文件<select aria-label="按文件筛选" value={file} onChange={event => setFile(event.target.value)}><option value="">全部文件</option>{[...new Set(entries.map(row => row.file))].map(value => <option key={value}>{value}</option>)}</select></label><label>调用<select aria-label="按调用筛选" value={call} onChange={event => setCall(event.target.value)}><option value="">全部调用</option>{[...new Set(entries.map(row => row.call_id))].map(value => <option key={value}>{value}</option>)}</select></label><span>{filtered?.length} / {entries.length} 条</span></div> : null}
    {entries?.length === 0 ? <p role="status">此会话暂无工具级编辑记录。工作区成果可在任务证据中查看；其归因范围是整次执行。</p> : null}
    {filtered?.length === 0 && entries?.length ? <p role="status">没有同时匹配此文件与调用的变更。</p> : null}
    {filtered?.map(entry => <DiffEntry key={binding(entry.seq, entry)} entry={entry} single={filtered.length === 1}>
      <DiffComments key={entry.version_digest ?? String(entry.seq)} entry={entry} request={request} comments={(byEntry.get(binding(entry.seq, entry)) ?? []).filter(matches)} enabled={canComment} stateEnabled={stateEnabled} refresh={() => void load()} added={comment => setComments(rows => rows.some(row => row.id === comment.id) ? rows : [...rows, comment])} />
    </DiffEntry>)}
    {entries?.length === 200 ? <p>当前显示最近 200 条编辑记录。</p> : null}
    {orphaned.length ? <details className="lumo-diff-comments"><summary>历史版本评论（{orphaned.length}）</summary><p>原变更版本不在当前读取范围内；这些评论不会计为当前版本的处理结论。</p>{orphaned.filter(matches).map(comment => <DiffCommentItem key={session + ':' + comment.id + ':' + (comment.resolution?.revision ?? 0)} comment={comment} request={request} enabled={stateEnabled} stale refresh={() => void load()} />)}</details> : null}
  </section>
}
