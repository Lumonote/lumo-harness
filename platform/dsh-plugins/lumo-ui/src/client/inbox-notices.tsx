import { useState } from 'react'
import { reportLabel } from './manager-api.ts'
import { ManagerReports } from './project-manager.tsx'
import type { ReportNotice } from './personal-inbox.ts'
import type { RemoteRequest } from './chat-remote-api.ts'
import type { Actor } from './project-plan.ts'

export function InboxReports({notices,request,actor,onOpen}:{notices: ReportNotice[]; request:RemoteRequest;actor:Actor;onOpen(id:string):void}) {
  const [active,setActive]=useState('')
  const selected=notices.find(n=>JSON.stringify([n.project,n.selected])===active)
  if(!notices.length)return null
  return <section className="pm-work" aria-label="报告通知">
    <label>项目报告 · 最近 {notices.length} 份
      <select value={selected ? active : ''} onChange={e=>setActive(e.target.value)}>
        <option value="">选择报告查看</option>
        {notices.map(n=>{const key=JSON.stringify([n.project,n.selected]);return <option key={key} value={key}>{n.project} · {reportLabel(n.selected)}</option>})}
      </select>
    </label>
    {selected ? <ManagerReports key={active} project={selected.project} actor={actor} request={request} editable={false} initial={selected.selected} open={onOpen}/> : null}
  </section>
}
