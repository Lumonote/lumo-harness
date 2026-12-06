import { useCallback, useEffect, useRef, useState } from 'react'
import { FlowRunsPanel } from './flow-runs-panel.tsx'
import { watchAskUpdates } from './ask-refresh.ts'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
interface Entry { id: string; title: string; category: 'approval' | 'input' | 'effect' | 'recovery'; flowId: string; flowName: string; projectId: string; runId: number; nodeId: string; attempt: number; revision: string; reason: string }
interface Page { items: Entry[]; next_cursor: string }
const labels = { approval: '等待审批', input: '补充材料', effect: '核查外部效果', recovery: '流程异常' }
const valid = (value: Page): boolean => !!value && typeof value.next_cursor === 'string' && Array.isArray(value.items) && value.items.every(item => item && typeof item.id === 'string' && typeof item.title === 'string' && Object.hasOwn(labels, item.category) && typeof item.flowId === 'string' && typeof item.flowName === 'string' && typeof item.nodeId === 'string' && Number.isSafeInteger(item.runId) && item.runId > 0 && typeof item.reason === 'string' && typeof item.revision === 'string')

export function FlowInboxPanel({ request, identity, refreshKey }: { request: Request; identity: string; refreshKey: number }) {
  const [page, setPage] = useState<Page>({ items: [], next_cursor: '' }), [cursors, setCursors] = useState([''])
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [selected, setSelected] = useState<Entry | null>(null)
  const sequence = useRef(0), cursor = cursors[cursors.length - 1]!
  const load = useCallback(async () => {
    const epoch = ++sequence.current
    setBusy(true)
    try {
      const result = await request<Page>(`/lumo/api/workforce/flow-inbox?${new URLSearchParams({ cursor })}`)
      if (epoch !== sequence.current) return
      if (!valid(result)) throw new Error('流程待办响应无效。')
      setPage(result); setError('')
      setSelected(previous => previous && result.items.find(item => item.id === previous.id && item.revision === previous.revision) || null)
    } catch (reason) { if (epoch === sequence.current) { setPage({ items: [], next_cursor: '' }); setSelected(null); setError(reason instanceof Error ? reason.message : String(reason)) } }
    finally { if (epoch === sequence.current) setBusy(false) }
  }, [request, identity, cursor])
  useEffect(() => { setCursors(['']); setSelected(null) }, [identity])
  useEffect(() => { void load(); const dispose = watchAskUpdates(load, () => undefined); return () => { sequence.current++; dispose() } }, [load, refreshKey])
  return <section aria-label="流程审批与异常待办" aria-busy={busy}>
    <h3>流程审批与异常</h3><p>查看指定给你的审批、补充材料与外部效果核查。处理后由原执行者继续流程。</p>
    {error ? <p role="alert">流程待办暂不可用：{error}</p> : null}
    <div className="lumo-market-note-grid">{page.items.map(item => <article key={item.id}><span>{labels[item.category]}</span><b>{item.title}</b><small>{item.flowName} · 执行 #{item.runId}</small><p>{item.reason}</p><button type="button" className="lumo-button lumo-secondary" onClick={() => setSelected(item)}>处理待办：{item.title}</button></article>)}</div>
    {!busy && !error && !page.items.length ? <p>当前页没有待处理流程{page.next_cursor ? '，可继续查看下一页' : ''}。</p> : null}
    {cursors.length > 1 || page.next_cursor ? <div className="lumo-surface-actions"><button type="button" disabled={busy || cursors.length === 1} onClick={() => setCursors(previous => previous.slice(0, -1))}>上一页流程待办</button><button type="button" disabled={busy || !page.next_cursor} onClick={() => setCursors(previous => [...previous, page.next_cursor])}>下一页流程待办</button></div> : null}
    {selected ? <div><button type="button" onClick={() => { setSelected(null); void load() }}>关闭流程待办</button><FlowRunsPanel key={`${identity}:${selected.id}:${selected.revision}`} request={request} flows={[{ id: selected.flowId, name: selected.flowName }]} initialSelection={{ flowId: selected.flowId, runId: selected.runId, nodeId: selected.nodeId }} /></div> : null}
  </section>
}
