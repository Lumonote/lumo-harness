// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ProjectWork } from '../src/client/project-work.tsx'
import { PlanDefaultsPanel } from '../src/client/plan-defaults.tsx'
import { PlanMemory } from '../src/client/plan-memory.tsx'
import { receiptSummary } from '../src/client/plan-evidence.tsx'
import { takeAgentRoom } from '../src/client/agent-navigation.ts'
import { scopeKey } from '../src/client/acp-session-state.ts'
import { collaborationRoute } from '../src/collaboration-api.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { portfolioRows } from '../src/client/project-portfolio.tsx'
import { analyzePlan, blankNode, changedNodes, newPlan, planSchedule, projectReport, readPlans, workflowPlan, type Plan } from '../src/client/project-plan.ts'
import type { ProjectWorkflow } from '../../acp-engines/src/project-workflow-model.ts'
import type { RemoteRequest } from '../src/client/chat-remote-api.ts'

const actor = { realm: 'test', userId: 'owner' }
function sample(): Plan {
  const nodes = ['A','B','C'].map((id,i)=>({ ...blankNode(id), title:['接口','页面','联调'][i]!, instruction:`完成${id}`, criteria:['测试通过'], days:i+1, milestone:'发布', depends:i===2?['A','B']:[] }))
  return {id:'plan1',owner:'owner',source:'flow',room:'room',project:'p1',revision:1,active:false,updated:'2026-12-14T00:00:00Z',spec:{...newPlan(),title:'项目交付',nodes},
    bindings:{A:{task:'ta',state:'COMPLETED',business:'DONE',worker:'user:dev',cost:2},B:{task:'tb',state:'COMPLETED',business:'IN_REVIEW',worker:'user:dev'}}}
}
const page = (p:Plan) => ({plans:[p],project:p.project,user:actor.userId,realm:actor.realm,role:'owner',more:false,history:[{revision:1,author:'owner',reason:'创建计划',spec:p.spec,at:p.updated}]})
const click = (name:string|RegExp) => fireEvent.click(screen.getByRole('button',{name}))
afterEach(()=>{cleanup();vi.unstubAllGlobals()})

describe('project plan projections',()=>{
  it('binds independent review to the contract, run, reviewer and exact output', () => {
    const contract_digest = 'a'.repeat(64), manifest_digest = 'b'.repeat(64)
    const receipt = {contract_digest,manifest_digest,
      contract:{realm:actor.realm,task_id:'t',run_id:'r',responsible_user_id:'producer',reviewer_user_id:'reviewer'},
      manifest:{contract_digest,artifacts:[]}, review:{contract_digest,manifest_digest,reviewer_user_id:'reviewer',verdict:'approve' as const}}
    expect(receiptSummary(receipt,actor.realm,'t','r')).toContain('独立审核通过')
    expect(receiptSummary(receipt,actor.realm,'t','r2')).toContain('不符')
    expect(receiptSummary({...receipt,manifest_digest:'d'.repeat(64)},actor.realm,'t','r')).toContain('不符')
    expect(receiptSummary({...receipt,contract:{...receipt.contract,responsible_user_id:'reviewer'}},actor.realm,'t','r')).toContain('不符')
  })
  it('calculates the longest remaining path without assuming completion is acceptance',()=>{
    const plan=sample(), a=analyzePlan(plan,new Date('2026-12-15T00:00:00Z'))
    expect(a.completed).toHaveLength(1)
    expect(a.rows[1]?.state).toBe('执行结束 · 待评审')
    expect(a.rows[2]?.waiting).toEqual(['B'])
    expect(a.schedule).toMatchObject({path:['B','C'],days:5})
    expect(a.rows[2]?.forecast).toBe('2026-12-19')
    expect(a.spent).toBe(2);expect(a.forecastCost).toBe(12)
    plan.spec.nodes[1]!.days=0
    expect(analyzePlan(plan).schedule.days).toBeUndefined()
    expect(analyzePlan(plan).forecastCost).toBeUndefined()
  })
  it('previews downstream changes and refuses cycles and missing prerequisites',()=>{
    const before=sample().spec, after=sample().spec
    after.nodes[0]!.due='2026-12-30'
    expect(changedNodes(before,after)).toEqual({changed:['A'],downstream:['C']})
    after.nodes[0]!.depends=['C'];expect(()=>planSchedule(after.nodes)).toThrow('循环依赖')
    after.nodes[0]!.depends=['gone'];expect(()=>planSchedule(after.nodes)).toThrow('前置任务')
  })
  it('excludes private room history and workspace facts from workflow import',()=>{
    const run={goal:'交付',maxParallel:2,repository:{root:'/private'},checks:['secret'],tasks:[{id:'A',title:'开发',instruction:'完成任务',acceptanceCriteria:['可复现'],capabilities:['testing'],dependsOn:[],reply:'private',sessionId:'secret'}]} as unknown as ProjectWorkflow
    const body=workflowPlan(run);expect(JSON.stringify(body)).not.toMatch(/secret|private|sessionId/)
    expect(body.nodes[0]).toMatchObject({id:'A',skills:['testing'],criteria:['可复现'],worker:'',policy:'accepted'})
  })
  it('distinguishes hidden work, missing data and shared resources in reports',()=>{
    const a=sample(),b=sample();a.bindings.B={restricted:true}
    expect(projectReport(a,'交付报告')).not.toContain('页面')
    expect(analyzePlan(a).schedule.known).toBe(false)
    a.bindings.B={state:'RUNNING',worker:'dev'};b.bindings.B={state:'QUEUED',worker:'dev'}
    const summary=portfolioRows([{id:'p1',name:'one',plans:[a]},{id:'p2',name:'two',plans:[b]},{id:'p3',name:'three'}])
    expect(summary.shared).toEqual([['dev',new Set(['p1','p2'])]])
    expect(summary.rows[2]?.cost).toBeUndefined()
  })
  it('rejects stale and mismatched server identities',async()=>{
    const response=page(sample())
    for(const extra of [{realm:'other'},{user:'other'},{project:'wrong'}]){
      await expect(readPlans(vi.fn().mockResolvedValue({...response,...extra}),'p1',new URLSearchParams(),new AbortController().signal,actor)).rejects.toThrow('变化')
    }
  })
})

describe('project work interactions',()=>{
  it('opens the latest authorized activity in the room and keeps restricted attempts out of the timeline', async () => {
    const p = sample()
    p.bindings.A = { restricted: true, task: 'hidden', node: 'hidden-node', updated: '2026-12-16T00:00:00Z' }
    p.bindings.B = { ...p.bindings.B, attempt: 2, node: 'node-B', updated: '2026-12-15T00:00:00Z' }
    const request = vi.fn().mockResolvedValue(page(p))
    render(<ProjectWork request={request} actor={actor} project={p.project} initialId={p.id} room={p.room} trajectory/>)
    const timeline = await screen.findByLabelText('项目轨迹时间线')
    expect(timeline.querySelector('button')?.textContent).toContain('第 2 次运行 · user:dev · node-B')
    expect(timeline.textContent).not.toMatch(/hidden-node|A · 接口/)
    expect(request).toHaveBeenCalledTimes(1)
    click(/B · 页面/)
    expect(request.mock.calls.some(([url]) => String(url).endsWith('/tasks/tb/runs'))).toBe(true)
    click('返回轨迹'); click(/v1 · 创建计划/)
    expect(screen.getByRole('button', {name:'版本'}).getAttribute('aria-pressed')).toBe('true')
  })
  it('prevents self-review defaults and submits an account-scoped revision only as owner', async () => {
    const defaults = { revision: 3, worker: 'dev', reviewer: 'reviewer', reminder_hours: 24 }
    const writes: object[] = []
    const request = vi.fn(async (_path: string, init?: RequestInit) => {
      const response = { realm: actor.realm, user: actor.userId, project: 'p1', defaults }
      if (init?.method !== 'POST') return response
      const body = JSON.parse(String(init.body))
      writes.push(body)
      return { ...response, defaults: { ...body.defaults, revision: 4 } }
    })
    const panel = (editable: boolean) => <PlanDefaultsPanel editable={editable} project="p1" actor={actor}
      request={request as RemoteRequest} members={[{ userId: 'dev' }, { userId: 'reviewer' }]}/>
    const view = render(panel(false))
    fireEvent.click(screen.getByText('新计划默认值'))
    await screen.findByLabelText('默认任务负责人')
    expect(screen.queryByRole('button', { name: '保存默认值' })).toBeNull()
    view.rerender(panel(true))
    fireEvent.change(screen.getByLabelText('默认评审联系人'), { target: { value: 'dev' } })
    expect((screen.getByRole('button', { name: '保存默认值' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('默认评审联系人'), { target: { value: 'reviewer' } })
    fireEvent.change(screen.getByLabelText('默认催办间隔（小时）'), { target: { value: '12' } })
    click('保存默认值')
    await screen.findByText('已保存，仅对新计划生效')
    expect(writes).toEqual([{ action: 'defaults', expected_user: 'owner', expected_realm: 'test', defaults: { ...defaults, reminder_hours: 12 } }])
  })
  it('scopes my work to actionable visible items and keeps the filter on return', async () => {
    const p = sample()
    p.owner = 'sender'
    p.spec.reviewer = actor.userId
    p.bindings.C = { restricted: true }
    render(<ProjectWork request={vi.fn().mockResolvedValue(page(p))} actor={actor} project="p1" initialId={p.id}/>)
    await screen.findByRole('button', { name: '待我处理 1 项' })
    click('待我处理 1 项')
    expect(screen.queryByRole('button', {name:/A · 接口/})).toBeNull()
    expect(screen.queryByRole('button', {name:/C · 联调/})).toBeNull()
    click(/B · 页面/); click('返回任务')
    expect(screen.getByRole('button', {name:'待我处理 1 项'}).getAttribute('aria-pressed')).toBe('true')
  })
  it('keeps the previous schedule in force until an owner explicitly approves the proposed revision', async () => {
    const p = sample(), next = sample().spec
    next.nodes[1]!.due = '2026-12-18'
    p.pending = { author: actor.userId, spec: next, reason: '联调改期' }
    const writes: object[] = []
    const request = vi.fn(async (_path: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return page(p)
      writes.push(JSON.parse(String(init.body)))
      delete p.pending; p.spec = next; p.revision++
      return { project: p.project, id: p.id }
    })
    render(<ProjectWork request={request as RemoteRequest} actor={actor} project="p1" initialId={p.id}/>)
    await screen.findByText('联调改期')
    expect(screen.queryByRole('button', {name:'启动派单'})).toBeNull()
    expect(screen.getByText(/影响下游：C/)).toBeTruthy()
    expect((screen.getByRole('button',{name:'退回'}) as HTMLButtonElement).disabled).toBe(true)
    click('批准变更')
    await screen.findByRole('button',{name:'启动派单'})
    expect(writes).toEqual([{id:p.id, action:'approve',expected:1,expected_user:'owner',expected_realm:'test'}])
  })

  it('drafts date adjustments without writing or altering a completed task', async () => {
    const p = sample()
    p.spec.nodes.forEach(n => { n.due = '2020-01-01' })
    const request = vi.fn().mockResolvedValue(page(p))
    render(<ProjectWork request={request} actor={actor} project="p1" initialId={p.id}/>)
    await screen.findByText('排期'); click('排期')
    fireEvent.click(screen.getByText('改期建议 · 2 项')); click('预填改期申请')
    const dates = screen.getAllByLabelText('承诺日期') as HTMLInputElement[]
    expect(dates[0]!.value).toBe('2020-01-01')
    expect(dates[1]!.value > '2020-01-01').toBe(true)
    expect(request.mock.calls.some(([,init]) => init?.method === 'POST')).toBe(false)
  })

  it('opens a local room only after matching the exact account, workflow and acknowledgement', async () => {
    const p = sample()
    let match = false
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ identity: actor, room: { ...actor, id: p.room,
      workflows: [{ id: p.source, handoff: { project: p.project, realm: actor.realm, user: actor.userId, connection: '', plan: match ? p.id : 'another' } }] } })))
    render(<ProjectWork request={vi.fn().mockResolvedValue(page(p))} actor={actor} project="p1" initialId={p.id}/>)
    await screen.findByText('返回来源群组'); click('返回来源群组')
    await screen.findByText('当前设备或账号无法确认来源群组')
    expect(takeAgentRoom(scopeKey(actor))).toBeUndefined()
    match = true; click('返回来源群组')
    await waitFor(() => expect(takeAgentRoom(scopeKey(actor))).toBe(p.room))
  })

  it('rechecks published cross-project references and removes a revoked result', async () => {
    const record = { id:'m1',realm:actor.realm,project_id:'p2',state:'published',revision:2,title:'技术决策',text:'方案正文',task_id:'ta',run_id:'ra',source_sha256:'a'.repeat(64) }
    let withdrawn = false
    const request = vi.fn(async (path:string) => {
      if(path.includes('/directory?')) return {viewer:actor,projects:[{id:'p2',name:'历史项目',status:'active'}]}
      if(path.includes('/p2/memories?')) return {memories:withdrawn?[]:[record],next_cursor:''}
      throw Error(path)
    })
    render(<PlanMemory request={request as RemoteRequest} actor={actor} project="p1"/>)
    fireEvent.click(screen.getByText('项目决策与经验'))
    await screen.findByText('查阅其他项目'); click('查阅其他项目')
    fireEvent.change(await screen.findByLabelText('经验来源'),{target:{value:'p2'}});click('检索')
    await screen.findByText('方案正文'); click('核对来源并生成引用')
    const value = (await screen.findByLabelText('来源引用') as HTMLInputElement).value
    expect(value).toContain('p2 / m1 v2'); expect(value).not.toContain('方案正文')
    withdrawn=true; click('核对来源并生成引用')
    await screen.findByRole('alert')
    expect(screen.queryByText('方案正文')).toBeNull();expect(screen.queryByLabelText('来源引用')).toBeNull()
  })

  it('refuses invalid graphs and malformed binding facts before rendering',async()=>{
    const a=sample(), b=sample()
    a.spec.nodes[0]!.depends=['C']; b.bindings.A!.cost='invalid' as unknown as number
    for (const p of [a,b]) {
      await expect(readPlans(vi.fn().mockResolvedValue(page(p)),p.project,new URLSearchParams(),new AbortController().signal,actor)).rejects.toThrow()
    }
  })

  it('opens the exact task, verifies current evidence, preserves filters and clears data on revocation',async()=>{
    const p=sample();let denied=false
    const request=vi.fn(async(path:string)=>{
      if(denied)throw Error('已撤权')
      if(path.includes('/plans?'))return page(p)
      if(path.endsWith('/delegations/tb'))return {id:'tb',project_id:'p1',title:'页面',business_state:'IN_REVIEW',state:'COMPLETED'}
      if(path.endsWith('/runs'))return {runs:[{id:'rb',task_id:'tb',attempt:2,state:'COMPLETED',assigned_node_id:'node-2'}]}
      if(path.endsWith('/result'))return {task_id:'tb',run_id:'rb',summary:'页面测试通过'}
      if(path.endsWith('/artifacts'))return {artifacts:[{id:'a',name:'版本补丁',sha256:'commit-digest'}]}
      if(path.endsWith('/audit'))return {events:[]}
      throw Error(path)
    })
    render(<ProjectWork request={request as RemoteRequest} actor={actor} project="p1"/>)
    await screen.findByText('项目交付');click(/项目交付/);await screen.findByText('执行结束 · 待评审')
    click(/待评审 1/);expect(screen.queryByText('A · 接口')).toBeNull();click(/B · 页面/)
    await screen.findByText('页面测试通过');expect(screen.getByText(/commit-digest/)).toBeTruthy()
    click('返回任务');expect(screen.queryByText('A · 接口')).toBeNull()
    click('看板');click(/B · 页面/);await screen.findByText('页面测试通过');click('返回看板')
    click('排期');expect(screen.getByText(/B → C/)).toBeTruthy();click('版本');expect(screen.getByText(/创建计划/)).toBeTruthy()
    click('报告');click('周报');expect(screen.getByRole('link',{name:'导出'}).getAttribute('download')).toBe('plan1-周报.md')
    denied=true;click('刷新计划');await screen.findByRole('alert');expect(screen.queryByText('项目交付')).toBeNull()
  })
  it('writes the selected revision, expected identity and a reason; does not implicitly dispatch',async()=>{
    const p=sample(); const writes:unknown[]=[]
    const request=vi.fn(async(_path:string,init?:RequestInit)=>{
      if(init?.method!=='POST')return page(p)
      writes.push(JSON.parse(String(init.body)));return {id:p.id,project:p.project}
    })
    render(<ProjectWork request={request as RemoteRequest} project="p1" actor={actor} initialId="plan1"/>)
    await screen.findByText('修订');click('修订');click('提交变更审批');await screen.findByRole('alert');expect(writes).toHaveLength(0)
    fireEvent.change(screen.getByLabelText('变更原因'),{target:{value:'评审后调整'}});click('提交变更审批')
    await waitFor(()=>expect(writes).toHaveLength(1))
    expect(writes[0]).toMatchObject({action:'revise',id:'plan1',expected:1,expected_user:'owner',expected_realm:'test',reason:'评审后调整'})
  })
  it('binds progress requests to the open project and rejects a foreign row',async()=>{
    const request=vi.fn(async(path:string)=>path.includes('/plans?')?page(sample()):path==='/auth/account'?{roles:[]}:{items:[{task:{id:'bad',project_id:'p2',title:'other project',state:'RUNNING'},health:{blocked:false,overdue:false,stale:false,awaiting_review:false}}],summary_scope:'filtered_scope',summary:{total:1,active:1,blocked:0,overdue:0,stale:0,awaiting_review:0,accepted:0,at_risk:0}})
    render(<ProjectWork request={request as RemoteRequest} project="p1" actor={actor}/>)
    await screen.findByText('项目交付');click('任务进度');await screen.findByRole('alert')
    expect(request.mock.calls.some(([path])=>path.includes('project_id=p1'))).toBe(true)
    expect(screen.queryByText('other project')).toBeNull();expect(screen.queryByLabelText('项目 ID')).toBeNull()
  })
})

it('forwards only the scoped project plan route, permitted filters, and bounded POST payload', async () => {
  const forward=vi.fn(), reject=vi.fn(), payload=Buffer.from('{"action":"pause"}')
  const readBody=vi.fn().mockResolvedValue(payload)
  const send=(method:string, suffix:string)=>collaborationRoute({method,url:`/lumo/api/projects/p1/plans${suffix}`} as IncomingMessage,{} as ServerResponse,{forward,reject,readBody})
  expect(await send('GET','?room=a&offset=20&realm=foreign&user=other')).toBe(true)
  expect(forward).toHaveBeenCalledWith('/v1/projects/p1/plans?room=a&offset=20','GET',undefined)
  expect(await send('GET','?id=a&room=b&events=1&after=last&known=version&realm=foreign&task=another')).toBe(true)
  expect(forward).toHaveBeenCalledWith('/v1/projects/p1/plans?id=a&room=b&events=1&after=last&known=version','GET',undefined)
  expect(await send('POST','')).toBe(true)
  expect(readBody).toHaveBeenCalledWith(expect.anything(),256<<10)
  expect(forward).toHaveBeenCalledWith('/v1/projects/p1/plans','POST',payload)
  expect(await send('DELETE','')).toBe(true);expect(reject).toHaveBeenCalledWith(405,expect.any(String))
  expect(await send('POST','/execute')).toBe(false);expect(forward).toHaveBeenCalledTimes(3)
})
