import { useEffect, useState } from 'react'
import { isInboxPage, type InboxPage } from './personal-inbox.ts'
import type { Actor } from './project-plan.ts'
import type { RemoteRequest } from './chat-remote-api.ts'
import { visiblePoll } from './visible-poll.ts'
import './inbox-focus.css'

type Summary = InboxPage & { due:number; urgent:number; reviews:number; deferred:number }
export function DailyBrief({ request,actor,open }:{ request:RemoteRequest; actor?:Actor;open():void }) {
  const [stats,setStats]=useState<number[]>()
  useEffect(()=>{
    const controller=new AbortController()
    const clear=()=>setStats(undefined)
    window.addEventListener('offline',clear)
    const dispose=visiblePoll(async()=>{
      try {
        const p=await request<Summary>('/lumo/api/workforce/inbox?summary=1',{cache:'no-store',signal:controller.signal})
        if(controller.signal.aborted || navigator.onLine===false)return
        if(!isInboxPage(p) || !p.actions || !p.realm || !p.user || (actor && (actor.realm!==p.realm || actor.userId!==p.user))
          || ![p.due,p.urgent,p.reviews,p.deferred].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=p.total)) {clear();return false}
        setStats([p.total-p.deferred,p.due,p.urgent,p.reviews])
      }catch{if(!controller.signal.aborted)clear();return false}
    },60000)
    return ()=>{controller.abort();dispose();window.removeEventListener('offline',clear)}
  },[request,actor?.realm,actor?.userId])
  if(!stats)return null
  return <div className="lumo-inbox-brief" aria-label="工作概览">
    <button type="button" onClick={open}>我的待办 · {stats[0]}</button>
    <small>截至今日到期 {stats[1]} · 风险 {stats[2]} · 待验收 {stats[3]}</small>
  </div>
}
