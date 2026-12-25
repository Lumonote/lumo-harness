import { useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { CONNECTIONS, connectionRequest } from './connected-context.ts'
import { executionID, type RemoteRequest } from './chat-remote-api.ts'
import { reduceTranscript, type AskView, type TranscriptItem } from './acp-session-state.ts'
import { AgentPermissionRequest } from './agent-permission-request.tsx'
import { AgentMarkdown } from './agent-chat-message.tsx'
import { AgentPlan, AgentToolResult } from './agent-execution-content.tsx'
import { RefreshIcon } from './chat-icons.tsx'

interface Execution {
  taskId: string; runId: string; attempt: number; projectId: string; title: string
  sessionScope: { realm: string; userId: string; projectId: string }
  sessionId?: string; engineId?: string; phase: 'preparing' | 'running' | 'completed' | 'failed' | 'cancelled'; sessionState?: string
  asks: Array<AskView & { realm: string; requester_user_id: string; project_id?: string }>
  warnings?: string[]
  events: Array<{ seq: number; event: Record<string, unknown> }>
  result?: { state: string; summary: string }
}
interface Page { identity: { realm: string; userId: string }; executions: Execution[] }
interface Props { connectionId: string; taskId: string; runId: string; attempt: number; projectId: string; request?: RemoteRequest }
const phases = { preparing: '准备工作区', running: '执行中', completed: '已完成', failed: '失败', cancelled: '已取消' }
const errorText = (value: unknown) => value instanceof Error ? value.message : '本机执行状态不可用'

/** The task/run mapping is verified by the local runner. Native asks retain
 * their original IDs and options; the browser cannot choose a session scope. */
export function ConnectedExecutionPanel(props: Props) {
  const key = JSON.stringify([props.connectionId, props.taskId, props.runId, props.attempt, props.projectId])
  return <ScopedConnectedExecutionPanel key={key} {...props} />
}

function ScopedConnectedExecutionPanel({ connectionId, taskId, runId, attempt, projectId, request = connectionRequest }: Props) {
  const base = `${CONNECTIONS}/${encodeURIComponent(connectionId)}/runner/executions`
  const [execution, setExecution] = useState<Execution>(), [error, setError] = useState(''), [answerError, setAnswerError] = useState('')
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [revision, setRevision] = useState(0)
  const identity = useRef<string | undefined>(undefined), mounted = useRef(true), pending = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    const abort = new AbortController(); let inflight = false
    const refresh = async () => {
      if (inflight || abort.signal.aborted) return
      inflight = true
      try {
        const value = await request<Page>(`${base}?${new URLSearchParams({ task_id: taskId, run_id: runId })}`, { signal: abort.signal })
        if (!value?.identity || !executionID(value.identity.realm) || !executionID(value.identity.userId) || !Array.isArray(value.executions) || value.executions.length > 1) throw new Error('本机执行身份响应无效')
        const nextIdentity = JSON.stringify([value.identity.realm, value.identity.userId])
        if (identity.current && identity.current !== nextIdentity) throw new Error('本机账号已变化，请重新打开任务')
        const next = value.executions[0]
        if (next && (next.taskId !== taskId || next.runId !== runId || next.attempt !== attempt || next.projectId !== projectId || typeof next.title !== 'string'
          || next.sessionScope?.realm !== value.identity.realm || next.sessionScope?.userId !== value.identity.userId || !executionID(next.sessionScope?.projectId)
          || !Object.hasOwn(phases, next.phase) || (next.sessionId !== undefined && !executionID(next.sessionId))
          || (next.warnings !== undefined && (!Array.isArray(next.warnings) || !next.warnings.every(warning => typeof warning === 'string')))
          || !Array.isArray(next.asks) || !next.asks.every(ask => executionID(ask.id) && ask.status === 'pending' && ask.realm === next.sessionScope.realm && ask.requester_user_id === next.sessionScope.userId && ask.project_id === next.sessionScope.projectId && !!next.sessionId && ask.source?.session_ref === next.sessionId && typeof ask.title === 'string' && Array.isArray(ask.options) && ask.options.length > 0 && ask.options.every(option => typeof option.id === 'string' && typeof option.label === 'string'))
          || !Array.isArray(next.events) || !next.events.every(entry => Number.isSafeInteger(entry.seq) && entry.seq > 0 && entry.event && entry.event.sessionId === next.sessionId))) throw new Error('本机执行记录与当前任务或账号不匹配')
        if (!abort.signal.aborted) { identity.current = nextIdentity; setExecution(next); setError('') }
      } catch (reason) { if (!abort.signal.aborted) { setExecution(undefined); setError(errorText(reason)) } }
      finally { inflight = false; if (!abort.signal.aborted) setLoading(false) }
    }
    const visible = () => { if (!document.hidden) void refresh() }
    void refresh(); const timer = window.setInterval(visible, 3000)
    window.addEventListener('focus', visible); document.addEventListener('visibilitychange', visible)
    return () => { abort.abort(); window.clearInterval(timer); window.removeEventListener('focus', visible); document.removeEventListener('visibilitychange', visible) }
  }, [request, base, taskId, runId, attempt, projectId, revision])
  const answer = async (ask: Execution['asks'][number], value: string) => {
    if (pending.current || !execution?.asks.some(current => current.id === ask.id && current.options?.some(option => option.id === value))) return
    pending.current = true; setBusy(true); setAnswerError('')
    try {
      await request(`${base}/answer`, { method: 'POST', body: JSON.stringify({ taskId, runId, askId: ask.id, value }) })
      if (mounted.current) { setExecution(current => current ? { ...current, asks: current.asks.filter(item => item.id !== ask.id) } : undefined); setRevision(value => value + 1) }
    } catch (reason) { if (mounted.current) { setExecution(undefined); setAnswerError(errorText(reason)); setRevision(value => value + 1) } }
    finally { pending.current = false; if (mounted.current) setBusy(false) }
  }
  if (!execution && !error && !answerError) return null
  const items = (execution?.events ?? []).reduce<TranscriptItem[]>((items, row) => reduceTranscript(items, row.event), [])
    .filter(item => item.kind !== 'text' || item.role === 'agent')
  return <section className="lumo-connected-execution" aria-label="本机任务执行">
    <header><b>本机开发工具</b><Button size="sm" aria-label="刷新本机任务执行" title="刷新" disabled={busy || loading} onClick={() => setRevision(value => value + 1)}><RefreshIcon size={15} /></Button></header>
    {error || answerError ? <p role="alert">{answerError || error}</p> : null}
    {execution ? <><small>{execution.engineId ?? '受管工具'} · {execution.asks.length ? '等待本机授权' : phases[execution.phase]}{execution.sessionState === 'detached' ? ' · 进程已释放' : ''}</small>
      {execution.warnings?.length ? <p role="status">{execution.warnings.join('；')}</p> : null}
      {execution.asks.map(ask => <AgentPermissionRequest key={ask.id} ask={ask} member={execution.engineId} disabled={busy} answer={value => void answer(ask, value)} />)}
      {items.length ? <details><summary>本机执行记录</summary><div role="log">{items.map((item, index) => item.kind === 'text' ? <AgentMarkdown key={index} text={item.text} /> : item.kind === 'tool' ? <AgentToolResult key={index} item={item} /> : item.kind === 'plan' ? <AgentPlan key={index} entries={item.entries} /> : <small key={index}>{item.text}</small>)}</div></details> : null}
      {execution.result?.summary ? <p>{execution.result.summary}</p> : null}
    </> : null}
  </section>
}
