// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ApiError } from '../src/client/api.ts'
import { DailyBrief } from '../src/client/daily-brief.tsx'
import { focusInbox, type InboxEntry } from '../src/client/personal-inbox.ts'
import { PersonalInboxPanel } from '../src/client/personal-inbox-panel.tsx'
import { readPortfolioBatch } from '../src/client/portfolio-batch.ts'
import { PlanScopeError, schedulingLabel } from '../src/client/project-plan.ts'
import { ManagerReports } from '../src/client/project-manager.tsx'
import { deviceAdvice } from '../src/client/desktop-device-panel.tsx'

vi.mock('../src/client/flow-inbox-panel.tsx',()=>({FlowInboxPanel:()=>null}))
vi.mock('../src/client/automation-inbox-panel.tsx',()=>({AutomationInboxPanel:()=>null}))
beforeEach(()=>{vi.stubGlobal('EventSource',undefined)})
afterEach(()=>{cleanup();vi.unstubAllGlobals()})
const actor={realm:'r',userId:'u'}
const item:InboxEntry={id:'task',title:'修订文案',revision:'rev',urgent:false,read:false,category:'assigned'}
const inbox={user:'u',realm:'r',actions:true,items:[item],unread:1,total:1,next_cursor:'',due:1,urgent:0,reviews:0,deferred:0}
const projects=[{id:'one',name:'Roadmap'}]
const batch={user:'u',realm:'r',paginate:false,projects:[{id:'one',count:2,done:1,risks:0,limited:false,assignments:[
  {plan:'first',node:'n',worker:'user:u',title:'Design',priority:2,due:'',state:'QUEUED',days:2,downstream:0},
]}]}
it('accepts only current authorized portfolio rows and falls back on unsupported readers',async()=>{
  const read=(fn:ReturnType<typeof vi.fn>)=>readPortfolioBatch(fn,actor,projects,new AbortController().signal)
  const fn=vi.fn().mockResolvedValueOnce(batch).mockResolvedValueOnce({...batch,user:'b'}).mockResolvedValueOnce({...batch,paginate:true})
    .mockRejectedValueOnce(new ApiError(404,{},'missing')).mockRejectedValueOnce(new ApiError(401,{},'login'))
  expect((await read(fn))?.[0]?.assignments[0]).toMatchObject({name:'Roadmap',state:'排队中',queued:true})
  expect(fn.mock.calls[0]![0]).toBe('/lumo/api/projects/portfolio/summary?project=one')
  await expect(read(fn)).rejects.toBeInstanceOf(PlanScopeError)
  expect(await read(fn)).toBeUndefined()
  expect(await read(fn)).toBeUndefined()
  await expect(read(fn)).rejects.toThrow('login')
})
it('keeps priority, review and later views separate without hiding a changed revision',()=>{
  const now=new Date('2026-12-18T01:00:00Z')
  const items=[{...item,wakeAt:'2026-12-18T02:00:00Z'},{...item,id:'r',category:'review' as const},
    {...item,id:'t',commitment:'2026-12-18'},{...item,id:'e',escalated:true},{...item,revision:'updated'}]
  const g=focusInbox(items,now)
  expect(g.all.map(i=>i.id)).toEqual(['e','t','r','task'])
  expect(g.later).toHaveLength(0)
  expect(focusInbox(items.slice(0,1),now).later).toHaveLength(1)
})
it('keeps urgent approvals in both views and counts them only once in the list',()=>{
  const review={...item,category:'review' as const,urgent:true}
  const groups=focusInbox([review],new Date())
  expect(groups.focus).toEqual([review])
  expect(groups.reviews).toEqual([review])
  expect(groups.all).toEqual([review])
})
it('snoozes selected exact revisions only and re-reads the page',async()=>{
  const request=vi.fn().mockResolvedValueOnce(inbox).mockResolvedValueOnce({changed:1,user:'u',realm:'r'})
    .mockResolvedValue({...inbox,items:[{...item,wakeAt:new Date(Date.now()+3600000).toISOString()}]})
  render(<PersonalInboxPanel request={request} actor={actor} onOpen={vi.fn()}/>)
  fireEvent.click(await screen.findByRole('checkbox',{name:'选择 修订文案'}))
  fireEvent.click(screen.getByText('1 小时后提醒'))
  await waitFor(()=>expect(request).toHaveBeenCalledTimes(3))
  expect(JSON.parse(request.mock.calls[1]![1].body)).toEqual({realm:'r',user:'u',items:[{id:'task',revision:'rev'}],minutes:60})
  await waitFor(()=>expect(screen.queryByText('修订文案')).toBeNull())
  fireEvent.click(screen.getByRole('button',{name:/稍后提醒/}))
  expect(screen.getByText('修订文案')).toBeTruthy()
})
it('uses totals from the full inbox rather than counting the first page',async()=>{
  const open=vi.fn()
  const request=vi.fn().mockResolvedValue({...inbox,items:[],total:160,deferred:4})
  render(<DailyBrief request={request} actor={actor} open={open}/>)
  fireEvent.click(await screen.findByText('我的待办 · 156'))
  expect(request.mock.calls[0]![0]).toBe('/lumo/api/workforce/inbox?summary=1')
  expect(open).toHaveBeenCalledTimes(1)
})
it('displays queue, retry and device diagnostics without declaring an uncertain run stopped',()=>{
  const label=schedulingLabel({state:'QUEUED',scheduling:'deferred',delivery_attempts:2,retry_at:'2026-12-18T10:23:45Z'})
  expect(label).toContain('10:23:45 UTC')
  expect(label).toContain('2 次')
  const hints=deviceAdvice({available:true,config:{gateway:'',realm:'r',node_id:'n',trust_file:'',server_ca:'',task_runner_socket:'',allowed_digests:[],client_version:'1'},
    status:{state:'active',paused:false,connected:true,runner_ready:true,last_gateway_at:'2026-12-18T00:00:00Z',certificate_expires:'2026-12-20T02:00:00Z'}},Date.parse('2026-12-18T01:00:00Z'))
  expect(hints).toHaveLength(2)
})
it('approves only the observed failed run, without retrying it',async()=>{
  const since='2026-12-18T01:00:00Z'
  const report={role:'owner',user:'u',realm:'r',project:'p',selected:'latest',generated:since,reports:[],
    watch:{settings:{enabled:true,revision:3,minutes:15,escalate_hours:1,daily:true,weekly:false,hour_utc:1,weekday:1,review_repeat:true}},
    summary:{total:1,active:0,accepted:0,review:0,changed:1,escalated:0,risks:[{task:'t',title:'提案',since,escalated:false,reason:'failed',recovery:{run:'r2',attempt:2,granted:false}}]}}
  const request=vi.fn().mockResolvedValue(report)
  render(<ManagerReports project="p" actor={actor} request={request} editable/>)
  fireEvent.click(await screen.findByText('批准恢复'))
  await waitFor(()=>expect(request).toHaveBeenCalledTimes(2))
  expect(JSON.parse(request.mock.calls[1]![1].body)).toMatchObject({expected_user:'u',expected_realm:'r',action:'approve_recovery',task_id:'t',run_id:'r2',expected:3})
})
