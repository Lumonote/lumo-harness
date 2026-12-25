import { useCallback, useEffect, useRef, useState } from 'react'
import { watchAskUpdates } from './ask-refresh.ts'
import { openOperationsTarget } from './operations-navigation.ts'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
interface Issue { automationId: string; projectId: string; projectName: string; flowName: string; spec: string; reason: string }
interface Page { items: Issue[]; next_cursor: string }
const empty: Page = { items: [], next_cursor: '' }
const valid = (value: Page): boolean => !!value && typeof value.next_cursor === 'string' && Array.isArray(value.items) && value.items.every(item => item && ['automationId', 'projectId', 'projectName', 'flowName', 'spec', 'reason'].every(key => typeof item[key as keyof Issue] === 'string') && item.automationId && item.projectId)

export function AutomationInboxPanel({ request, identity, refreshKey }: { request: Request; identity: string; refreshKey: number }) {
  const [page, setPage] = useState<Page>(empty), [cursors, setCursors] = useState([''])
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const sequence = useRef(0), cursor = cursors[cursors.length - 1]!
  const load = useCallback(async () => {
    const epoch = ++sequence.current
    setBusy(true)
    try {
      const result = await request<Page>(`/lumo/api/workforce/automation-inbox?${new URLSearchParams({ cursor })}`)
      if (epoch !== sequence.current) return
      if (!valid(result)) throw new Error('调度待办响应无效。')
      setPage(result); setError('')
    } catch (reason) {
      if (epoch === sequence.current) { setPage(empty); setError(reason instanceof Error ? reason.message : String(reason)) }
    } finally { if (epoch === sequence.current) setBusy(false) }
  }, [request, identity, cursor])
  useEffect(() => { setCursors(['']) }, [identity])
  useEffect(() => {
    setPage(empty); setError(''); void load()
    const dispose = watchAskUpdates(load, () => undefined)
    return () => { ++sequence.current; dispose() }
  }, [load, refreshKey])
  return <section aria-label="定期任务异常待办" aria-busy={busy}>
    <h3>定期任务异常</h3><p>这些规则当前无法调度下一次运行，请在对应项目的自动化调度中修正规则。已停用、到期或静默的规则不提醒。</p>
    {error ? <p role="alert">调度待办暂不可用：{error}</p> : null}
    <div className="lumo-market-note-grid">{page.items.map(item => <article key={item.automationId}><span>调度异常</span><b>{item.flowName}</b><small>{item.projectName} · {item.automationId}</small><p>{item.reason}</p><p>当前规则：{item.spec}</p><button type="button" className="lumo-button lumo-secondary" onClick={() => openOperationsTarget({ kind: 'project', id: item.projectId })}>处理调度：{item.flowName}</button></article>)}</div>
    {!busy && !error && !page.items.length ? <p>当前没有定期任务调度异常。</p> : null}
    {cursors.length > 1 || page.next_cursor ? <div className="lumo-surface-actions"><button type="button" disabled={busy || cursors.length === 1} onClick={() => setCursors(previous => previous.slice(0, -1))}>上一页调度待办</button><button type="button" disabled={busy || !page.next_cursor} onClick={() => setCursors(previous => [...previous, page.next_cursor])}>下一页调度待办</button></div> : null}
  </section>
}
