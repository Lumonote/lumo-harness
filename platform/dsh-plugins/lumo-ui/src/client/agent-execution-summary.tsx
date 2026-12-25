import { useMemo, useState } from 'react'
import { contextUsage, type ContextUsage } from '../../../acp-engines/src/session-protocol.ts'
import type { HistoryEvent, SessionView, TranscriptItem } from './acp-session-state.ts'
import { ExecutionTime } from './run-history.tsx'
import { toolStateLabel } from './tool-status.ts'
import { useListWindow } from './list-window.tsx'
import './agent-execution-summary.css'

// Usage readings are snapshots of context occupancy. Adding them would
// overcount history and would still not measure billable token consumption.
export function sessionReadings(history: readonly HistoryEvent[], sessionId: string) {
  let usage: ContextUsage | undefined
  let start: string | undefined, end: string | undefined
  let turns = 0
  for (const { event } of history) {
    if (event.sessionId !== sessionId) continue
    const at = typeof event.at === 'string' ? event.at : undefined
    if (event.type === 'session.usage') usage = contextUsage(event.usage) ?? usage
    if (event.type === 'turn.started') { turns++; start = at; end = undefined }
    if (event.type === 'turn.ended') end = at
  }
  return { usage, turns, start, end }
}

function executionDetails(items: readonly TranscriptItem[]) {
  let calls = 0, failures = 0
  const edited = new Map<string, { index: number; state: string }>()
  let plan: { index: number; done: number; total: number; active?: number | undefined } | undefined
  items.forEach((item, index) => {
    if (item.kind === 'plan' && item.entries.length) {
      const current = item.entries.findIndex(entry => entry.status === 'in_progress' || entry.status === 'running')
      plan = { index, done: item.entries.filter(entry => entry.status === 'completed').length, total: item.entries.length, active: current < 0 ? undefined : current + 1 }
    }
    if (item.kind !== 'tool') return
    calls++
    if (item.status === 'failed') failures++
    for (const diff of item.diffs ?? []) if (diff.path) edited.set(diff.path, { index, state: item.status })
  })
  return { calls, failures, files: [...edited], plan }
}

export function AgentExecutionSummary({ session, events, items, partial, running, locate }: {
  session: SessionView; events: readonly HistoryEvent[]; items: readonly TranscriptItem[]
  partial: boolean; running: boolean; locate(index: number): void
}) {
  const { usage, turns, start, end } = useMemo(() => sessionReadings(events, session.id), [events, events.length, session.id])
  const { calls, failures, files, plan } = useMemo(() => executionDetails(items), [items])
  const page = useListWindow(files.length, '执行变更文件', { size: 12, scope: session.id })
  const model = session.models?.currentModelId ?? session.modelId
  return <section aria-label="会话执行概览" className="lumo-execution-overview">
    <strong>{session.engineId}{model ? ' · 当前模型 ' + model : ''}</strong>
    <span>{turns} 个回合 · 工具调用 {calls} 次{failures ? ' · 失败 ' + failures + ' 次' : ''}</span>
    {start ? <span>{running && !end ? '本轮' : '最近一轮'}耗时 <ExecutionTime running={running} start={start} end={end} /></span> : null}
    {partial ? <small>仅统计已加载的记录</small> : null}
    {usage ? <label>上下文已用 {usage.used.toLocaleString('en-US')} / {usage.size.toLocaleString('en-US')} tokens
      <meter min={0} max={usage.size} value={usage.used} />
    </label> : <small>引擎暂未上报上下文用量</small>}
    {plan ? <button type="button" onClick={() => locate(plan.index)}>计划完成 {plan.done} / {plan.total}{plan.active ? ' · 正在执行第 ' + plan.active + ' 步' : ''}</button> : null}
    {files.length ? <details><summary>文件差异 · {files.length} 个文件</summary>
      <small>选择文件查看最近一次相关工具调用</small>
      {page.controls}
      {files.slice(page.start, page.end).map(([path, entry]) => <button key={path} type="button" onClick={() => locate(entry.index)}>{path} · {toolStateLabel(entry.state)}</button>)}
    </details> : null}
  </section>
}

const sessionStateNames: Record<string, string> = {
  starting: '连接中', running: '运行中', detached: '可恢复', idle: '空闲', closed: '已关闭', new: '新会话',
}

export function useSessionFilters(sessions: SessionView[], identity: string, current?: string) {
  const [filter, setFilter] = useState({ identity, model: '', state: '', cwd: '' })
  const { model, state, cwd } = filter
  if (filter.identity !== identity) setFilter({ identity, model: '', state: '', cwd: '' })
  const { matching, models, states, folders } = useMemo(() => {
    const models = new Set<string>(), states = new Set<string>(), folders = new Set<string>()
    const matching = sessions.filter(item => {
      const reported = item.models?.currentModelId ?? item.modelId
      if (reported) models.add(reported)
      states.add(item.state)
      if (item.cwd) folders.add(item.cwd)
      return (!model || model === reported) && (!state || state === item.state) && (!cwd || cwd === item.cwd)
    })
    return { matching, models, states, folders }
  }, [sessions, model, state, cwd])
  const page = useListWindow(matching.length, '引擎会话', {
    scope: JSON.stringify([identity, model, state, cwd]), request: current, index: matching.findIndex(entry => entry.id === current),
  })
  const active = !!(model || state || cwd)
  const controls = sessions.length > 1 || active ? <div className="lumo-session-filters" role="group" aria-label="筛选引擎会话">
    <select aria-label="按会话工作区筛选" value={cwd} onChange={e => setFilter({ ...filter, cwd: e.target.value })}><option value="">全部工作区</option>
      {[...folders].map(id => <option key={id}>{id}</option>)}
    </select>
    <select aria-label="按会话模型筛选" value={model} onChange={e => setFilter({ ...filter, model: e.target.value })}><option value="">全部模型</option>
      {[...models].map(id => <option key={id}>{id}</option>)}
    </select>
    <select aria-label="按会话状态筛选" value={state} onChange={e => setFilter({ ...filter, state: e.target.value })}><option value="">全部状态</option>
      {[...states].map(id => <option key={id} value={id}>{sessionStateNames[id] ?? id}</option>)}
    </select>
    {active ? <button type="button" onClick={() => setFilter({ identity, model: '', state: '', cwd: '' })}>清除会话筛选</button> : null}
    {!matching.length ? <small>没有匹配的会话。</small> : null}
  </div> : null
  return { entries: matching.slice(page.start, page.end), controls: <>{controls}{page.controls}</> }
}
