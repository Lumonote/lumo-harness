import { useCallback, useEffect, useRef, useState } from 'react'
import { FlowInboxPanel } from './flow-inbox-panel.tsx'
import { AutomationInboxPanel } from './automation-inbox-panel.tsx'
import { deliveryLabel } from './project-plan.ts'
import './inbox-focus.css'
import { InboxReports } from './inbox-notices.tsx'
import { TaskQuestionsPanel } from './task-questions-panel.tsx'
import { focusInbox, isInboxPage, type InboxEntry, type InboxPage } from './personal-inbox.ts'
import { watchAskUpdates, type AskConnectionState } from './ask-refresh.ts'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
interface Actor { realm: string; userId: string }
const labels = { assigned: '指派给我', review: '等待验收', help: '需要协助' }
const emptyPage: InboxPage = { items: [], total: 0, unread: 0, next_cursor: '' }

export function PersonalInboxPanel({ request, actor, onOpen }: { request: Request; actor: Actor; onOpen: (id: string) => void }) {
  const identity = JSON.stringify([window.location.origin, actor.realm, actor.userId])
  const [page, setPage] = useState<InboxPage>(emptyPage)
  const [filter, setFilter] = useState('all')
  const [view,setView] = useState<'all'|'focus'|'reviews'|'later'>('all')
  const [checked,setChecked] = useState<Set<string>>(new Set())
  const [updating,setUpdating] = useState(false)
  const [now,setNow] = useState(() => new Date())
  const [flowRevision, setFlowRevision] = useState(0)
  const [cursors, setCursors] = useState([''])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [reading, setReading] = useState<string[]>([])
  const [connection, setConnection] = useState<AskConnectionState>('reconnecting')
  const sequence = useRef(0)
  const context = useRef(0)
  const pending = useRef(new Set<string>())
  const cursor = cursors[cursors.length - 1]!
  const load = useCallback(async () => {
    const generation = ++sequence.current
    setLoading(true)
    try {
      const result = await request<unknown>(`/lumo/api/workforce/inbox?${new URLSearchParams({ category: filter, limit: '50', cursor })}`)
      if (generation !== sequence.current) return
      if (!isInboxPage(result) || (result.actions || result.questions) && (result.realm!==actor.realm || result.user!==actor.userId)) throw new Error('待办列表响应无效。')
      setPage(result); setNow(new Date()); setError('')
    } catch (reason) {
      if (generation === sequence.current) { setPage(emptyPage); setError(reason instanceof Error ? reason.message : String(reason)) }
    } finally { if (generation === sequence.current) setLoading(false) }
  }, [request, identity, filter, cursor])
  useEffect(() => { setCursors(['']); setFilter('all') }, [identity])
  useEffect(() => {
    ++context.current; setPage(emptyPage); setChecked(new Set()); setUpdating(false); setView('all'); pending.current.clear(); setReading([]); void load()
    const dispose = watchAskUpdates(load, state => {
      setConnection(state)
      if (state==='paused' && navigator.onLine===false) { ++sequence.current; setPage(emptyPage); setChecked(new Set()); setLoading(false) }
    })
    return () => { ++sequence.current; ++context.current; dispose() }
  }, [load])
  const keyOf = (entry: InboxEntry) => JSON.stringify([entry.id,entry.revision])
  const groups = focusInbox(page.items,now)
  const shown = groups[view]
  const chosen = shown.filter(entry=>checked.has(keyOf(entry)))
  useEffect(()=>{
    const times=page.items.flatMap(item=>item.wakeAt ? [Date.parse(item.wakeAt)] : []).filter(t=>t>now.getTime())
    if (!times.length) return
    const timer=window.setTimeout(()=>{setNow(new Date()); if (!document.hidden && navigator.onLine!==false) void load()},Math.max(10, Math.min(...times)-Date.now()+10))
    return ()=>window.clearTimeout(timer)
  },[page,now,load])
  const bulk=async(minutes:number)=>{
    if (!chosen.length || updating || !page.actions) return
    const generation=context.current
    setUpdating(true)
    try {
      const result=await request<{realm:string;user:string;changed:number}>('/lumo/api/workforce/inbox',{method:'PUT',body:JSON.stringify({
        realm:actor.realm,user:actor.userId,items:chosen.map(({id,revision})=>({id,revision})),minutes,
      })})
      if (generation!==context.current) return
      if (result?.realm!==actor.realm || result.user!==actor.userId || result.changed!==chosen.length) throw Error('批量回执不一致')
      setChecked(new Set()); await load()
    } catch(reason) {
      if (generation===context.current) await load()
      if (generation===context.current) setError(reason instanceof Error ? reason.message : String(reason))
    } finally { if(generation===context.current)setUpdating(false) }
  }
  const markRead = async (entry: InboxEntry) => {
    if (entry.read || pending.current.has(entry.id)) return
    const generation = context.current
    pending.current.add(entry.id); setReading([...pending.current])
    try {
      const receipt = await request<InboxEntry>(`/lumo/api/workforce/inbox/${encodeURIComponent(entry.id)}/read`, { method: 'PUT', body: JSON.stringify({ revision: entry.revision }) })
      if (generation !== context.current) return
      if (receipt.id !== entry.id || receipt.revision !== entry.revision || receipt.read !== true) throw new Error('已读回执与当前任务不一致。')
      // GET requests started before this acknowledgement may still contain
      // unread state. They must not undo this exact-revision server receipt.
      ++sequence.current
      setLoading(false)
      setPage(previous => {
        const current = previous.items.find(item => item.id === entry.id)
        if (!current || current.read || current.revision !== entry.revision) return previous
        return { ...previous, unread: Math.max(0, previous.unread - 1), items: previous.items.map(item => item.id === entry.id ? { ...item, read: true } : item) }
      })
    } catch (reason) {
      if (generation === context.current) {
        await load()
        if (generation === context.current) setError(reason instanceof Error ? reason.message : String(reason))
      }
    } finally {
      if (generation === context.current) { pending.current.delete(entry.id); setReading([...pending.current]) }
    }
  }
  return <section className="lumo-section lumo-personal-inbox" aria-label="我的待办" aria-busy={loading}>
    <div className="lumo-section-title"><div><b>我的待办</b><span>{page.unread} 项未读 · {page.total} 项</span></div><button type="button" className="lumo-button lumo-secondary" disabled={loading} onClick={() => { void load(); setFlowRevision(value => value + 1) }}>刷新待办</button></div>
    <label>待办类型 <select value={filter} onChange={event => { setFilter(event.target.value); setCursors(['']) }}><option value="all">全部</option>{Object.entries(labels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
    {error ? <p role="alert">{error}</p> : null}
    {connection === 'paused' ? <p role="status">网络离线或页面暂停，恢复后自动补齐待办。</p> : null}
    {page.notices?.length ? <InboxReports key={identity} notices={page.notices} actor={actor} request={request} onOpen={onOpen}/> : null}
    {page.questions && page.realm === actor.realm && page.user === actor.userId
      ? <TaskQuestionsPanel request={request} actor={actor} onOpen={onOpen} refreshKey={flowRevision}/> : null}
    {page.actions && page.items.length ? <>
      <nav className="lumo-inbox-focus" aria-label="本页待办筛选">
        {([['all','当前待办'],['focus','风险与到期'],['reviews','待我验收'],['later','稍后提醒']] as const).map(([id,name])=>
          <button type="button" key={id} aria-pressed={view===id} onClick={()=>{setView(id);setChecked(new Set())}}>{name}<span>{groups[id].length}</span></button>)}
      </nav>
      <div className="lumo-inbox-bulk"><label><input type="checkbox" disabled={!shown.length || updating} checked={!!shown.length && chosen.length===shown.length}
        onChange={event=>setChecked(event.target.checked ? new Set(shown.map(keyOf)) : new Set())}/>选择本页 {chosen.length}/{shown.length}</label>
        <button type="button" disabled={updating || !chosen.length} onClick={()=>void bulk(0)}>批量已读</button>
        {view==='later' ? <button type="button" disabled={updating || !chosen.length} onClick={()=>void bulk(-1)}>移回当前待办</button> :
          <><button type="button" disabled={updating || !chosen.length} onClick={()=>void bulk(60)}>1 小时后提醒</button>
          <button type="button" disabled={updating || !chosen.length} onClick={()=>void bulk(1440)}>24 小时后提醒</button></>}
      </div>
    </> : null}
    <div className="lumo-market-note-grid">{(page.actions ? shown : page.items).map(item => <article key={item.id} data-priority={item.urgent ? 'urgent' : undefined}>
      {page.actions ? <label className="lumo-inbox-pick"><input type="checkbox" disabled={updating} checked={checked.has(keyOf(item))}
        onChange={event=>{const next=new Set(checked);if (event.target.checked) next.add(keyOf(item));else next.delete(keyOf(item));setChecked(next)}} aria-label={`选择 ${item.title}`}/>{item.wakeAt ? `提醒时间 ${new Date(item.wakeAt).toLocaleString()}` : '选择'}</label> : null}
      <span>{labels[item.category]}{item.escalated ? ' · 项目风险升级' : item.urgent ? ' · 优先关注' : ''}{!item.read ? ' · 未读' : ''}</span><b>{item.title}</b>
      {item.projectId ? <small>项目 {item.projectId}</small> : null}
      {item.business ? <small>{deliveryLabel(item.business)}</small> : null}
      {item.commitment ? <small>承诺日期 {item.commitment}</small> : null}
      <div className="lumo-surface-actions"><button type="button" className="lumo-button lumo-secondary" onClick={() => { void markRead(item); onOpen(item.id) }}>打开任务</button><button type="button" className="lumo-button lumo-secondary" disabled={updating || item.read || reading.includes(item.id)} onClick={() => void markRead(item)}>标为已读</button></div>
    </article>)}</div>
    {!loading && !error && !(page.actions ? shown : page.items).length ? <p>当前没有此类待办。</p> : null}
    <div className="lumo-surface-actions"><button type="button" disabled={loading || cursors.length === 1} onClick={() => setCursors(previous => previous.slice(0, -1))}>上一页待办</button><span>第 {cursors.length} 页</span><button type="button" disabled={loading || !page.next_cursor} onClick={() => setCursors(previous => [...previous, page.next_cursor])}>下一页待办</button></div>
    <FlowInboxPanel key={`flows:${identity}`} request={request} identity={identity} refreshKey={flowRevision} />
    <AutomationInboxPanel key={`automations:${identity}`} request={request} identity={identity} refreshKey={flowRevision} />
    <small>已读状态随账号保存；任务更新或风险升级后重新提醒。验收权限以任务页核验为准。</small>
  </section>
}
