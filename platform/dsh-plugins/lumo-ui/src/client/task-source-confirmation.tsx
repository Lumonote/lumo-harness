import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, ApiError } from './api.ts'
import { visiblePoll } from './visible-poll.ts'
import { ShieldIcon } from './chat-icons.tsx'
import './task-source-confirmation.css'

const base = '/lumo/api/task-sources/chat'
interface Props {
  channel: 'platform' | 'acp'
  sessionIds: string[]
  member?(id: string): string | undefined
}
interface Preview {
  sessionId: string
  channel: Props['channel']
  confirmationId: string
  target: string
  label: string
  action: string
  input: Record<string, string>
  labels: Record<string, string>
  phrase: string
  expiresAt: number
}

function valid(item: Preview, channel: Props['channel'], ids: string[]) {
  return item?.channel === channel && ids.includes(item.sessionId) &&
    [item.confirmationId, item.target, item.label, item.action, item.phrase].every(value => typeof value === 'string' && value.trim()) &&
    Number.isFinite(item.expiresAt) && item.expiresAt > Date.now() &&
    [item.input, item.labels].every(values => values && typeof values === 'object' && !Array.isArray(values) &&
      Object.values(values).every(value => typeof value === 'string'))
}

// Replacing the scope unmounts the old dialog immediately, including any typed phrase.
export function TaskSourceConfirmation({ channel, sessionIds, member }: Props) {
  const ids = [...new Set(sessionIds.filter(Boolean))].sort()
  const scope = JSON.stringify({ channel, sessionIds: ids })
  return ids.length ? <Queue key={scope} scope={scope} member={member} /> : null
}

function Queue({ scope, member }: { scope: string; member: Props['member'] }) {
  const [preview, setPreview] = useState<Preview>()
  const [error, setError] = useState('')
  const anchor = useRef<HTMLSpanElement>(null)
  const sent = useRef(new Set<string>())
  const sending = useRef(false)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    const { channel, sessionIds } = JSON.parse(scope) as Props
    const controller = new AbortController()
    const hidden = () => document.hidden || !!anchor.current?.parentElement?.closest('[hidden], [inert]')
    const stop = visiblePoll(async () => {
      if (sending.current) return
      if (hidden()) { setPreview(undefined); return }
      try {
        const result = await api<{ previews: Preview[] }>(base + '/pending', {
          method: 'POST', body: scope, signal: controller.signal,
        })
        if (controller.signal.aborted || sending.current) return
        const items = Array.isArray(result?.previews) && !hidden() ? result.previews.filter(item =>
          valid(item, channel, sessionIds) && !sent.current.has(item.confirmationId)) : []
        setPreview(current => items.find(item => item.confirmationId === current?.confirmationId) ?? items[0])
      } catch (reason) {
        if (!controller.signal.aborted && !sending.current) setPreview(undefined)
        if (reason instanceof ApiError && [401, 403, 404, 501].includes(reason.status)) stop()
        return false
      }
    }, 2500, ['focus'])
    return () => { mounted.current = false; controller.abort(); stop() }
  }, [scope])
  useEffect(() => {
    if (!preview) return
    const timer = window.setTimeout(() => setPreview(undefined), Math.max(0, preview.expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [preview])

  const answer = async (item: Preview, decision: 'approve' | 'reject', phrase: string) => {
    const { confirmationId, channel, sessionId } = item
    if (sending.current || sent.current.has(confirmationId) || item.expiresAt <= Date.now() ||
        (decision === 'approve' && phrase !== item.phrase)) return
    sent.current.add(confirmationId)
    sending.current = true
    setError('')
    try {
      await api(base + '/answer', {
        method: 'POST',
        body: JSON.stringify({ confirmationId, channel, sessionId, decision, ...(decision === 'approve' && { phrase }) }),
      })
    } catch {
      if (mounted.current) setError('未收到确认回执，请核对对话结果或操作审计。系统不会自动重试。')
    } finally {
      sending.current = false
      if (mounted.current) setPreview(undefined)
    }
  }

  return <>
    <span hidden ref={anchor} />
    {error && <p role="alert">{error} <button type="button" onClick={() => setError('')}>关闭</button></p>}
    {preview && <ConfirmationDialog key={preview.confirmationId} preview={preview} member={member?.(preview.sessionId)} answer={answer} />}
  </>
}

function ConfirmationDialog({ preview, member, answer }: {
  preview: Preview
  member: string | undefined
  answer(item: Preview, decision: 'approve' | 'reject', phrase: string): Promise<void>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [phrase, setPhrase] = useState('')
  const [busy, setBusy] = useState(false)
  const title = useId(), prompt = useId()
  useEffect(() => {
    const node = dialog.current!
    if (node.showModal) node.showModal()
    else node.open = true
    return () => node.close?.()
  }, [])
  const submit = (decision: 'approve' | 'reject') => {
    if (busy || (decision === 'approve' && phrase !== preview.phrase)) return
    setBusy(true)
    void answer(preview, decision, phrase)
  }
  // Keep this outside the conversation composer. Never append the approval phrase to its draft.
  return createPortal(<dialog className="lumo-ops-confirm" ref={dialog} role="alertdialog" aria-labelledby={title}
    onCancel={event => { event.preventDefault(); submit('reject') }}
    onKeyDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
    <header><ShieldIcon size={18} /><h2 id={title}>确认执行「{preview.label}」</h2></header>
    <p>{member && <><bdi>{member}</bdi> 请求执行此操作。</>}确认后将直接变更外部系统，请核对目标与参数。</p>
    <dl>
      <div><dt>目标</dt><dd>{preview.target}</dd></div>
      {Object.entries(preview.input).map(([key, value]) =>
        <div key={key}><dt>{preview.labels[key] || key}</dt><dd>{value}</dd></div>)}
    </dl>
    <label>
      <span id={prompt}>手动输入 <code>{preview.phrase}</code> 以确认本次操作</span>
      <input type="text" aria-label="确认短语" aria-describedby={prompt} autoComplete="off" spellCheck={false}
        disabled={busy} onPaste={event => event.preventDefault()} onDrop={event => event.preventDefault()}
        value={phrase} onChange={event => setPhrase(event.target.value)} />
    </label>
    <footer>
      <small role="status">{busy ? '已提交，等待回执…' : '有效至 ' + new Date(preview.expiresAt).toLocaleTimeString()}</small>
      <button type="button" disabled={busy} onClick={() => submit('reject')}>拒绝</button>
      <button type="button" disabled={busy || phrase !== preview.phrase} onClick={() => submit('approve')}>确认执行</button>
    </footer>
  </dialog>, document.body)
}
