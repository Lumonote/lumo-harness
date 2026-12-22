import { useEffect, useRef, useState } from 'react'
import { commandReasons, parseAttention, type AttentionItem } from '../thread-attention.ts'
import type { Actor } from './project-plan.ts'
import type { RemoteRequest } from './chat-remote-api.ts'
import { visiblePoll } from './visible-poll.ts'
import { RefreshIcon } from './chat-icons.tsx'

interface Props {
  actor: Actor
  project: string
  request: RemoteRequest
  open?: ((id: string) => void) | undefined
}
type Row = AttentionItem & { editable: boolean }
type Report = { items: Row[]; next: string }
const date = (value: string) => new Date(value).toLocaleString('zh-CN',{hour12:false})

export function ThreadAttentionPanel(props: Props) {
  const [expanded,setExpanded] = useState(false)
  return <section className="pm-recovery-list" aria-label="线程核查">
    <div className="pm-actions">
      <button type="button" aria-expanded={expanded} onClick={()=>setExpanded(v=>!v)}>线程核查</button>
      <small>检查领取后未确认的命令、回执冲突与计量授权</small>
    </div>
    {expanded ? <CommandList key={JSON.stringify([props.actor.realm,props.actor.userId,props.project])} {...props}/> : null}
  </section>
}

function CommandList({actor,project,request,open}: Props) {
  const path = '/lumo/api/projects/'+encodeURIComponent(project)+'/thread-commands'
  const [report,setReport] = useState<Report>()
  const [notice,setNotice] = useState(''), [problem,setProblem] = useState('')
  const [target,setTarget] = useState<Row>(), [busy,setBusy] = useState(false)
  const [pages,setPages] = useState(['']), [epoch,setEpoch] = useState(0)
  const posting = useRef<AbortController | undefined>(undefined)
  const after = pages[pages.length-1] ?? ''
  const refresh = () => { setTarget(undefined); setReport(undefined); setEpoch(n=>n+1) }
  const validScope = (data: Record<string,unknown>) => data?.projectId === project && data.realm === actor.realm && data.userId === actor.userId
  useEffect(()=>()=>posting.current?.abort(),[])
  useEffect(()=>{
    if (busy) return
    let read: AbortController | undefined
    const disconnect = () => {
      read?.abort(); setTarget(undefined); setReport(undefined)
      setProblem('已离线，重新连接后核对最新权限和命令状态。')
    }
    const stop = visiblePoll(async ()=>{
      const controller = new AbortController()
      read = controller
      try {
        const page = await request<Record<string,unknown>>(path+(after?'?after='+encodeURIComponent(after):''),{signal:controller.signal,cache:'no-store'})
        if (controller.signal.aborted) return
        if (!validScope(page)) throw Error('项目或账号已变化，请重新打开项目。')
        const parsed = parseAttention(page,project)
        if (parsed.next_cursor && pages.includes(parsed.next_cursor)) throw Error('核查游标未前进，请重新打开。')
        const raw = page.items as Record<string,unknown>[]
        const items = parsed.items.map((row,i)=>({...row,editable:raw[i]?.editable === true}))
        setTarget(old=>old && items.find(r=>r.id===old.id && r.reason===old.reason && r.editable && r.authorization_expires_at===old.authorization_expires_at && !r.has_successor))
        setReport({items,next:parsed.next_cursor}); setProblem('')
      } catch (error) {
        if (!controller.signal.aborted) { setReport(undefined); setTarget(undefined); setProblem(String(error)); return false }
      }
    },30000)
    window.addEventListener('offline',disconnect)
    if (navigator.onLine === false) disconnect()
    return ()=>{ stop(); read?.abort(); window.removeEventListener('offline',disconnect) }
  },[project,actor.realm,actor.userId,request,pages,after,epoch,busy])

  const write = async (row: Row,action: 'reconcile'|'reauthorize')=>{
    if (posting.current || !row.editable || row.has_successor || !report?.items.includes(row)) return
    const controller = new AbortController()
    posting.current = controller
    setBusy(true); setNotice(''); setProblem(''); setTarget(undefined)
    try {
      const response = await request<Record<string,unknown>>(path,{method:'POST',signal:controller.signal,
        body:JSON.stringify({action,id:row.id,taskId:row.task_id,expectedRealm:actor.realm,expectedUser:actor.userId,
          ...(action==='reauthorize'?{expectedExpiry:row.authorization_expires_at}:{})})})
      if (!validScope(response) || response.id!==row.id || response.action!==action) throw Error('操作回执不匹配')
      if (!controller.signal.aborted) setNotice(action==='reauthorize'?'已更新计量授权，请查看实际执行进展。':'已核对现有回合，未重新执行任务。')
    } catch (error) {
      if (!controller.signal.aborted) setNotice('操作未确认，请先核对现场。'+String(error))
    } finally {
      posting.current = undefined
      if (!controller.signal.aborted) {setBusy(false); setPages(['']); refresh()}
    }
  }
  return <>
    <div className="pm-actions">
      <button type="button" onClick={refresh} disabled={busy}><RefreshIcon/>重新核查</button>
      {pages.length>1 ? <button type="button" disabled={busy} onClick={()=>{refresh();setPages(p=>p.slice(0,-1))}}>上一页</button> : null}
      {report?.next ? <button type="button" disabled={busy} onClick={()=>{refresh();setPages(p=>[...p,report.next])}}>下一页</button> : null}
    </div>
    {problem ? <p role="alert">{problem}</p> : !report ? <small role="status">正在核对命令和执行权限…</small> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {report?.items.length===0 ? <small>本页没有需核查的可见命令。</small> : null}
    {report?.items.map(row => <section key={row.id} style={{overflowWrap:'anywhere'}}>
      <strong>{commandReasons[row.reason]}</strong>
      <p>任务 {row.task_id} · 线程 {row.thread_id} · 第 {row.attempt} 轮 · 节点 {row.node_id}</p>
      <small>命令 {row.state} · 回合 {row.round_state || '未确认'} · 最近进展 {date(row.last_progress_at)}</small>
      {row.claimed_at ? <small>领取于 {date(row.claimed_at)}</small> : null}
      {row.wake_deadline ? <small>信号截止 {date(row.wake_deadline)}</small> : null}
      {row.authorization_expires_at ? <small>授权截止 {date(row.authorization_expires_at)}</small> : null}
      {row.review_at ? <small>核查时间 {date(row.review_at)}</small> : null}
      {row.has_successor ? <small>已有后续回合，请先核查历史与外部影响。</small> : null}
      <div className="pm-actions">
        {open ? <button type="button" disabled={busy} onClick={()=>open(row.task_id)}>查看任务</button> : null}
        {row.editable && !row.has_successor && row.reconcile_available ?
          <button type="button" disabled={busy} onClick={()=>void write(row,'reconcile')}>核对回执</button> : null}
        {row.editable && !row.has_successor && row.reason==='waiting_authorization' && row.authorization_expires_at ?
          <button type="button" disabled={busy} onClick={()=>setTarget(row)}>重新授权</button> : null}
      </div>
      {target===row ? <div>
        <p>授权后，满足唤醒条件的原命令可按原预算继续执行并产生费用。请先核对任务、节点和轮次。</p>
        <div className="pm-actions">
          <button type="button" onClick={()=>void write(row,'reauthorize')}>确认使用原预算</button>
          <button type="button" onClick={()=>setTarget(undefined)}>返回</button>
        </div>
      </div> : null}
    </section>)}
  </>
}
