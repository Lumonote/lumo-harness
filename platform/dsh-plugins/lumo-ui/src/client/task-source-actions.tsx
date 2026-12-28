import { useCallback, useEffect, useRef, useState } from 'react'
import type { TaskSource, TaskSourceAction } from '../task-source-core.ts'
import { api } from './api.ts'
import { sourceValues, TaskSourceFields } from './task-source-fields.tsx'

interface Preview {
  confirmationId: string
  expiresAt: number
  action: string
  label: string
  target: string
  input: Record<string, string>
  phrase: string
}

const expired = '确认已过期，请重新预览。'
export const canExecute = (action: TaskSourceAction) => action.allowed && action.configured

export function TaskSourceActions({ source, name, onClose, onSubmit }: {
  source: TaskSource
  name: string
  onClose(): void
  onSubmit(): void
}) {
  const actions = source.actions ?? []
  const [choice, setChoice] = useState(() => actions.find(canExecute)?.id)
  const action = actions.find(item => item.id === choice)
  const [preview, setPreview] = useState<Preview>()
  const [phrase, setPhrase] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState('')
  const pending = useRef(false)
  const mounted = useRef(false)
  const unsubmitted = useRef<string | undefined>(undefined)
  const base = '/lumo/api/task-sources/' + encodeURIComponent(source.id)
  const cancel = useCallback(() => {
    const confirmationId = unsubmitted.current
    unsubmitted.current = undefined
    // Best effort. If the host is offline the unused confirmation will expire.
    if (confirmationId) void api(base + '/cancel', {
      method: 'POST', body: JSON.stringify({ confirmationId }), keepalive: true,
    }).catch(() => {})
  }, [base])
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; cancel() }
  }, [cancel])
  const reset = useCallback((reason = '') => {
    cancel()
    setPreview(undefined)
    setPhrase('')
    setError(reason)
  }, [cancel])
  useEffect(() => {
    if (!preview || busy) return
    const timer = window.setTimeout(() => reset(expired), Math.max(0, preview.expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [preview, busy, reset])

  const prepare = async (form: HTMLFormElement) => {
    if (pending.current || preview || !action || !canExecute(action)) return
    pending.current = true
    setBusy(true); setError('')
    try {
      const input = sourceValues(new FormData(form), action.fields)
      const data = await api<Preview>(base + '/prepare', {
        method: 'POST', body: JSON.stringify({ action: action.id, input }),
      })
      if (typeof data.confirmationId === 'string') unsubmitted.current = data.confirmationId
      if (!mounted.current) { cancel(); return }
      if (data.action !== action.id || ![data.confirmationId, data.phrase, data.target, data.label].every(value => typeof value === 'string' && value.trim()) ||
        !Number.isFinite(data.expiresAt) || !data.input || typeof data.input !== 'object' || Array.isArray(data.input) ||
        !Object.values(data.input).every(value => typeof value === 'string')) throw Error('预览数据不完整，请重新预览。')
      if (data.expiresAt <= Date.now()) throw Error(expired)
      setPreview(data)
    } catch (reason) { reset(reason instanceof Error ? reason.message : '暂时无法预览。') }
    finally { pending.current = false; setBusy(false) }
  }

  const execute = async () => {
    if (pending.current || !preview || !action || !canExecute(action) || preview.action !== action.id ||
      phrase !== preview.phrase || preview.confirmationId !== unsubmitted.current) return
    if (Date.now() >= preview.expiresAt) { reset(expired); return }
    pending.current = true
    unsubmitted.current = undefined
    setBusy(true)
    try {
      // Submit only the confirmation. Parameters and destination are bound by the host.
      const response = await api<{ message: string }>(base + '/execute', {
        method: 'POST', body: JSON.stringify({ confirmationId: preview.confirmationId, phrase }),
      })
      setResult(response.message || '操作已提交。')
      reset()
    } catch (reason) {
      reset((reason instanceof Error ? reason.message : '无法确认执行结果。') + ' 请先核对外部状态，再决定是否重新预览。')
    } finally {
      pending.current = false; setBusy(false)
      onSubmit()
    }
  }

  return <section className="lumo-source-editor" aria-label="执行操作">
    <div className="lumo-source-row">
      <strong>执行操作 · {name}</strong>
      <button type="button" disabled={busy} onClick={onClose}>返回来源</button>
    </div>
    {result ? <p role="status">{result} 请返回来源，重新读取以查看最新状态。</p> : <>
      <label>操作类型
        <select aria-label="操作类型" value={choice} disabled={busy} onChange={event => { reset(); setChoice(event.target.value) }}>
          {actions.map(item => <option key={item.id} value={item.id}>{item.label}{!item.allowed ? '（未授权）' : !item.configured && '（未配置）'}</option>)}
        </select>
      </label>
      {action?.setup && <p>{action.setup}</p>}
      {error && <p role="alert">{error}</p>}
      {action && !canExecute(action) && <p>{action.allowed ? '请先补全实例配置。' : '请在实例权限中授权此操作，并检查执行角色。'}</p>}
      {action && canExecute(action) && !preview && <form key={action.id} className="lumo-source-inputs" autoComplete="off"
        onSubmit={event => { event.preventDefault(); void prepare(event.currentTarget) }}>
        <TaskSourceFields fields={action.fields} />
        <div className="lumo-source-row">
          <span>预览时不会执行变更。</span>
          <button type="submit" disabled={busy}>{busy ? '预览中…' : '预览变更'}</button>
        </div>
      </form>}
      {preview && <>
        <p role="alert">确认后将直接修改外部系统。请核对目标、操作及全部参数。</p>
        <dl className="lumo-source-preview">
          <div><dt>目标</dt><dd>{preview.target}</dd></div>
          <div><dt>操作</dt><dd>{preview.label}</dd></div>
          {Object.entries(preview.input).map(([key, value]) =>
            <div key={key}><dt>{action?.fields.find(field => field.key === key)?.label ?? key}</dt><dd>{value}</dd></div>)}
        </dl>
        <label className="lumo-source-confirm">
          <span>请手动输入确认短语 <code>{preview.phrase}</code></span>
          <input aria-label="确认短语" autoComplete="off" spellCheck={false} value={phrase} disabled={busy}
            onPaste={event => event.preventDefault()} onDrop={event => event.preventDefault()} onChange={event => setPhrase(event.target.value)} />
          <small>确认有效至 {new Date(preview.expiresAt).toLocaleTimeString()}，取消或切换操作后需要重新预览。</small>
        </label>
        <div className="lumo-source-row">
          <button type="button" disabled={busy} onClick={() => reset()}>取消预览</button>
          <button type="button" className="lumo-source-danger" disabled={busy || phrase !== preview.phrase}
            onClick={() => void execute()}>{busy ? '执行中…' : '确认执行'}</button>
        </div>
      </>}
    </>}
  </section>
}
