import { Fragment, useEffect, useRef, useState, type FormEvent } from 'react'
import { parseAttributedDiff, type DiffComment, type DiffReviewEntry } from '../../../../shared/seam-contracts/diff-attribution.ts'
import { diffHunks } from './diff-hunks.ts'
export { diffLines, diffHunks, type DiffLine } from './diff-hunks.ts'
import './diff-review.css'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
export function DiffReviewPanel({ request, initialSession = '' }: { request: Request; initialSession?: string }) {
  const [session, setSession] = useState(initialSession), [entries, setEntries] = useState<DiffReviewEntry[] | null>(null)
  const [comments, setComments] = useState<DiffComment[]>([]), [canComment, setCanComment] = useState(false)
  const [file, setFile] = useState(''), [call, setCall] = useState('')
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const epoch = useRef(0)
  useEffect(() => () => { epoch.current++ }, [])
  async function load(ref = session.trim()) {
    const current = ++epoch.current
    setBusy(true); setError(''); setEntries(null); setComments([]); setCanComment(false); setFile(''); setCall('')
    try {
      const result = await request<{ session_ref: string; entries: DiffReviewEntry[]; comments?: DiffComment[]; comments_enabled?: boolean }>(`/lumo/api/diff-review?session=${encodeURIComponent(ref)}`)
      if (current !== epoch.current) return
      if (result.session_ref !== ref || !Array.isArray(result.entries) || result.entries.length > 200) throw new Error('变更记录与当前会话不一致')
      const rows = result.entries.map(row => {
        const parsed = parseAttributedDiff(row)
        if (parsed.session_id !== ref || !Number.isSafeInteger(row.seq) || row.seq < 0 || !Number.isFinite(row.time)
          || row.version_digest !== undefined && !/^[a-f0-9]{64}$/u.test(row.version_digest)) throw new Error('变更记录归因无效')
        return { ...parsed, seq: row.seq, time: row.time, ...(row.version_digest ? { version_digest: row.version_digest } : {}) }
      })
      const saved = result.comments ?? []
      if (!Array.isArray(saved) || saved.length > 1000 || saved.some(row => row.session_id !== ref || typeof row.text !== 'string' || row.text.length > 4000)) throw new Error('评论归属无效')
      setEntries(rows); setComments(saved); setCanComment(result.comments_enabled === true)
    } catch (reason) { if (current === epoch.current) setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { if (current === epoch.current) setBusy(false) }
  }
  useEffect(() => { setSession(initialSession); if (initialSession) void load(initialSession); else { epoch.current++; setEntries(null); setComments([]) } }, [initialSession, request])
  const filtered = entries?.filter(row => (!file || row.file === file) && (!call || row.call_id === call))
  return <section className="lumo-diff-review" aria-label="代码变更审阅">
    <header><h3>代码变更审阅</h3><p>按文件和调用核对变更；评论绑定文件内容、调用和归因版本。</p></header>
    <form className="lumo-inline-form" onSubmit={event => { event.preventDefault(); void load() }}>
      <label><span>会话 ID</span><input aria-label="变更审阅会话 ID" value={session} required maxLength={200} onChange={event => { epoch.current++; setSession(event.target.value); setEntries(null); setComments([]); setError(''); setBusy(false) }} placeholder="输入任务的会话 ID" /></label>
      <button className="lumo-button lumo-secondary" disabled={busy || !session.trim()}>{busy ? '正在读取…' : '读取变更'}</button>
    </form>
    {error ? <p role="alert">{error}</p> : null}
    {entries?.length ? <div className="lumo-diff-filters"><label>文件<select aria-label="按文件筛选" value={file} onChange={event => setFile(event.target.value)}><option value="">全部文件</option>{[...new Set(entries.map(row => row.file))].map(value => <option key={value}>{value}</option>)}</select></label><label>调用<select aria-label="按调用筛选" value={call} onChange={event => setCall(event.target.value)}><option value="">全部调用</option>{[...new Set(entries.map(row => row.call_id))].map(value => <option key={value}>{value}</option>)}</select></label><span>{filtered?.length} / {entries.length} 条</span></div> : null}
    {entries?.length === 0 ? <p role="status">此会话暂无工具级编辑记录。工作区成果可在任务证据中查看；其归因范围是整次执行。</p> : null}
    {filtered?.length === 0 && entries?.length ? <p role="status">没有同时匹配此文件与调用的变更。</p> : null}
    {filtered?.map(entry => <details className="lumo-diff-entry" key={`${session}:${entry.seq}:${entry.call_id}:${entry.version_digest ?? ''}`} open={filtered.length === 1}>
      <summary><b>{entry.file}</b><span>{entry.agent_id} · {entry.provider_id}/{entry.model_id}</span></summary>
      <p className="lumo-diff-source">会话 {entry.session_id} · 工具 {entry.tool} · 调用 {entry.call_id} · 记录 {entry.seq}{entry.version_digest ? ` · 版本 ${entry.version_digest.slice(0, 12)}` : ''}</p>
      <div className="lumo-diff-scroll"><table aria-label={`${entry.file} 代码变更`}><thead><tr><th>原行</th><th>新行</th><th>变更</th></tr></thead><tbody>{diffHunks(entry.before, entry.after).map((hunk, index) => <Fragment key={index}><tr className="lumo-diff-hunk"><td colSpan={3}><code>@@ -{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},{hunk.newCount} @@</code></td></tr>{hunk.lines.map((line, i) => <tr className={`lumo-diff-${line.kind}`} key={i}><td>{line.oldLine ?? ''}</td><td>{line.newLine ?? ''}</td><td><code>{line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' '}{line.text}</code></td></tr>)}</Fragment>)}</tbody></table></div>
      <DiffComments key={entry.version_digest ?? String(entry.seq)} entry={entry} request={request} comments={comments.filter(row => row.entry_seq === entry.seq && row.version_digest === entry.version_digest)} enabled={canComment} added={comment => setComments(rows => rows.some(row => row.id === comment.id) ? rows : [...rows, comment])} />
    </details>)}
    {entries?.length === 200 ? <p>当前显示最近 200 条编辑记录。</p> : null}
  </section>
}

function DiffComments({ entry, request, comments, enabled, added }: { entry: DiffReviewEntry; request: Request; comments: DiffComment[]; enabled: boolean; added(comment: DiffComment): void }) {
  const [text, setText] = useState(''), [side, setSide] = useState(''), [line, setLine] = useState('')
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const active = useRef(true), pending = useRef<{ signature: string; id: string } | null>(null), sending = useRef(false)
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (sending.current || !entry.version_digest || !text.trim()) return
    const signature = JSON.stringify([text.trim(), side, line])
    if (pending.current?.signature !== signature) pending.current = { signature, id: crypto.randomUUID() }
    sending.current = true; setBusy(true); setError('')
    try {
      const result = await request<{ comment: DiffComment }>(`/lumo/api/diff-review/comments?session=${encodeURIComponent(entry.session_id)}`, { method: 'POST', body: JSON.stringify({ id: pending.current.id, entry_seq: entry.seq, call_id: entry.call_id, file: entry.file, version_digest: entry.version_digest, text: text.trim(), ...(side ? { side, line: Number(line) } : {}) }) })
      if (!active.current) return
      if (result.comment.session_id !== entry.session_id || result.comment.version_digest !== entry.version_digest) throw new Error('评论返回了其他版本')
      added(result.comment); setText(''); pending.current = null
    } catch (reason) { if (active.current) setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { sending.current = false; if (active.current) setBusy(false) }
  }
  return <section className="lumo-diff-comments" aria-label={`${entry.file} 审阅评论`}>
    {comments.map(comment => <p key={comment.id}><b>{comment.author_id}</b>{comment.side ? ` · ${comment.side === 'before' ? '原' : '新'}行 ${comment.line}` : ''}<span>{comment.text}</span></p>)}
    {enabled && entry.version_digest ? <form onSubmit={event => void submit(event)}><label>版本评论<textarea aria-label={`${entry.file} 评论`} value={text} onChange={event => setText(event.target.value)} maxLength={4000} rows={2} required disabled={busy} /></label><div className="lumo-diff-filters"><label>定位<select aria-label={`${entry.file} 评论位置`} value={side} onChange={event => setSide(event.target.value)} disabled={busy}><option value="">整个变更</option><option value="before">原文件行</option><option value="after">新文件行</option></select></label>{side ? <label>行号<input aria-label="评论行号" type="number" min={1} max={(side === 'before' ? entry.before : entry.after).split('\n').length} value={line} onChange={event => setLine(event.target.value)} required disabled={busy} /></label> : null}<button className="lumo-button lumo-secondary" disabled={busy || !text.trim()}>{busy ? '保存中…' : '保存评论'}</button></div></form> : null}
    {error ? <p role="alert">{error}</p> : null}
  </section>
}
