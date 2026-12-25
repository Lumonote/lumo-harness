import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { DiffComment, DiffReviewEntry } from '../../../../shared/seam-contracts/diff-attribution.ts'
import { DiffCommentItem } from './diff-comment-item.tsx'
type Request = <T>(path: string, init?: RequestInit) => Promise<T>

export function DiffComments({ entry, request, comments, enabled, stateEnabled, added, refresh }: { entry: DiffReviewEntry; request: Request; comments: DiffComment[]; enabled: boolean; stateEnabled: boolean; added(comment: DiffComment): void; refresh(): void }) {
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
      if (result.comment.session_id !== entry.session_id || result.comment.version_digest !== entry.version_digest
        || result.comment.id !== pending.current.id || result.comment.entry_seq !== entry.seq || result.comment.call_id !== entry.call_id
        || result.comment.file !== entry.file || result.comment.text !== text.trim()) throw new Error('评论返回了其他版本或内容')
      added(result.comment); setText(''); pending.current = null
    } catch (reason) { if (active.current) setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { sending.current = false; if (active.current) setBusy(false) }
  }
  return <section className="lumo-diff-comments" aria-label={`${entry.file} 审阅评论`}>
    {comments.map(comment => <DiffCommentItem key={comment.id + ':' + (comment.resolution?.revision ?? 0)} comment={comment} request={request} enabled={stateEnabled} refresh={refresh} />)}
    {enabled && entry.version_digest ? <form onSubmit={event => void submit(event)}><label>版本评论<textarea aria-label={`${entry.file} 评论`} value={text} onChange={event => setText(event.target.value)} maxLength={4000} rows={2} required disabled={busy} /></label><div className="lumo-diff-filters"><label>定位<select aria-label={`${entry.file} 评论位置`} value={side} onChange={event => setSide(event.target.value)} disabled={busy}><option value="">整个变更</option><option value="before">原文件行</option><option value="after">新文件行</option></select></label>{side ? <label>行号<input aria-label="评论行号" type="number" min={1} max={(side === 'before' ? entry.before : entry.after).split('\n').length} value={line} onChange={event => setLine(event.target.value)} required disabled={busy} /></label> : null}<button className="lumo-button lumo-secondary" disabled={busy || !text.trim()}>{busy ? '保存中…' : '保存评论'}</button></div></form> : null}
    {error ? <p role="alert">{error}</p> : null}
  </section>
}
