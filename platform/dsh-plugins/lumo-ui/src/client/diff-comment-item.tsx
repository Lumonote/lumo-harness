import { useEffect, useRef, useState } from 'react'
import type { DiffComment, DiffCommentResolution } from '../../../../shared/seam-contracts/diff-attribution.ts'
type Request = <T>(path: string, init?: RequestInit) => Promise<T>

export function validResolution(value: unknown): value is DiffCommentResolution {
  const row = value as DiffCommentResolution | undefined
  return !!row && typeof row.id === 'string' && Number.isSafeInteger(row.revision) && row.revision > 0 && row.revision <= 1000
    && (row.status === 'open' || row.status === 'resolved') && typeof row.author_id === 'string' && !!row.author_id
    && Number.isSafeInteger(row.created_at) && row.created_at >= 0
}

export function DiffCommentItem({ comment, request, enabled, stale = false, refresh }: {
  comment: DiffComment; request: Request; enabled: boolean; stale?: boolean; refresh(): void
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [history, setHistory] = useState<DiffCommentResolution[] | null>(null)
  const active = useRef(true), sending = useRef(false), pending = useRef<string | null>(null)
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  const base = '/lumo/api/diff-review/comments/state?session=' + encodeURIComponent(comment.session_id)
  const resolved = comment.resolution?.status === 'resolved'
  const change = async () => {
    if (sending.current) return
    sending.current = true; setBusy(true); setError(''); pending.current ??= crypto.randomUUID()
    const status = resolved ? 'open' : 'resolved', revision = comment.resolution?.revision ?? 0
    try {
      const result = await request<{ session_ref: string; comment_id: string; resolution: DiffCommentResolution }>(base, { method: 'POST',
        body: JSON.stringify({ id: pending.current, comment_id: comment.id, version_digest: comment.version_digest, expected_revision: revision, status }) })
      if (!active.current) return
      if (result.session_ref !== comment.session_id || result.comment_id !== comment.id || !validResolution(result.resolution)
        || result.resolution.id !== pending.current || result.resolution.revision !== revision + 1 || result.resolution.status !== status) throw new Error('评论状态回执不一致，请重新读取')
      // An idempotent retry may refer to a superseded state. Re-read the authority.
      refresh()
    } catch (reason) { if (active.current) setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { sending.current = false; if (active.current) setBusy(false) }
  }
  const loadHistory = async () => {
    if (sending.current) return
    if (history) { setHistory(null); return }
    sending.current = true; setBusy(true); setError('')
    try {
      const result = await request<{ session_ref: string; comment_id: string; history: DiffCommentResolution[] }>(base + '&comment=' + encodeURIComponent(comment.id))
      if (!active.current) return
      if (result.session_ref !== comment.session_id || result.comment_id !== comment.id || !Array.isArray(result.history) || result.history.length > 1000
        || result.history.some((row, i) => !validResolution(row) || row.revision !== i + 1 || row.status !== (i % 2 === 0 ? 'resolved' : 'open'))) throw new Error('评论处理历史不一致')
      setHistory(result.history)
    } catch (reason) { if (active.current) setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { sending.current = false; if (active.current) setBusy(false) }
  }
  return <article className="lumo-diff-comment" aria-label={comment.file + ' 评论：' + comment.text} data-status={resolved ? 'resolved' : 'open'}>
    {stale ? <p className="lumo-diff-source">{comment.file} · 调用 {comment.call_id} · 记录 {comment.entry_seq} · 版本 {comment.version_digest.slice(0, 12)}</p> : null}
    <p><b>{comment.author_id}</b>{comment.side ? ' · ' + (comment.side === 'before' ? '原' : '新') + '行 ' + comment.line : ''}<span>{comment.text}</span></p>
    <div className="lumo-diff-comment-actions"><span>{resolved ? '已处理' : '待处理'}{stale ? ' · 原变更版本不在当前记录中' : ''}</span>
      {comment.resolution ? <small>{comment.resolution.author_id} · 修订 {comment.resolution.revision}</small> : null}
      {enabled && !stale ? <button type="button" className="lumo-button lumo-secondary" disabled={busy || (comment.resolution?.revision ?? 0) >= 1000} onClick={() => void change()}>{resolved ? '重新打开' : '标记已处理'}</button> : null}
      {enabled ? <button type="button" className="lumo-button lumo-secondary" disabled={busy} onClick={() => void loadHistory()}>{history ? '收起处理历史' : '查看处理历史'}</button> : null}
    </div>
    {history ? history.length ? <ol aria-label="评论处理历史">{history.map(row => <li key={row.revision}>修订 {row.revision} · {row.status === 'resolved' ? '标记已处理' : '重新打开'} · {row.author_id} · {new Date(row.created_at).toLocaleString()}</li>)}</ol> : <p>尚无处理记录。</p> : null}
    {error ? <div role="alert">{error}<button type="button" className="lumo-button lumo-secondary" disabled={busy} onClick={refresh}>重新读取评论</button></div> : null}
  </article>
}
