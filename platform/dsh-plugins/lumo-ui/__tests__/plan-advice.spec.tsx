// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { analyzePlan, blankNode, newPlan, type Plan } from '../src/client/project-plan.ts'
import { capacitySchedule, durationHistory, projectQueue, recommendWorkers, reusableSpec, waitingCounts } from '../src/client/plan-advice.ts'
import { PlanCalendar } from '../src/client/plan-calendar.tsx'
import { portfolioRows, scanPortfolio } from '../src/client/project-portfolio.tsx'
import type { RemoteRequest } from '../src/client/chat-remote-api.ts'
import type { PlanEvent } from '../src/client/plan-activity.ts'

const actor = { realm: 'r', userId: 'u' }
const now = new Date('2026-12-18T15:40:00Z')
const make = ():Plan => ({
  id:'plan', owner:'u', project:'p', room:'room', source:'source', active:false, revision:2,
  updated:now.toISOString(), bindings:{}, spec:{...newPlan(), reviewer:'manager', cluster:'private', title:'发布',
    nodes:['A','B','C','D'].map((id,i) => ({...blankNode(id), title:'任务'+id, instruction:'完成', criteria:['通过'],
      skills:['dev'], days:[2,1,2,1][i]!, priority:[5,3,8,9][i]!, depends:i<2 ? [] : i===2 ? ['A'] : ['A','B','C'],
      due:'2026-12-21', worker:i===3 ? 'agent:ops' : 'user:dev'})) },
})
const click = (name:string|RegExp) => fireEvent.click(screen.getByRole('button',{name}))
afterEach(cleanup)

describe('capacity-aware plan scheduling', () => {
  it('re-evaluates priorities after each release, without double-counting downstream diamonds', () => {
    const p = make(), rows = analyzePlan(p,now).rows
    const s = capacitySchedule(rows,1,{parallel:2},now)!
    expect([...s.slots.keys()]).toEqual(['A','C','B','D'])
    expect(s.path).toEqual(['A','C','B','D'])
    expect(s.slots.get('B')).toMatchObject({start:4,forecast:'2026-12-22',late:1,reason:'个人在办上限 · C'})
    expect(s.slots.get('D')).toMatchObject({start:5,forecast:'2026-12-23',late:2})
    expect(waitingCounts(rows)('A')).toBe(2)
    expect(s.days).toBe(6)
    expect(capacitySchedule(rows,0,{parallel:2},now)!.days).toBe(5)
    expect(capacitySchedule(rows,0,{parallel:1},now)!.days).toBe(6)
    expect(capacitySchedule(rows,0,{parallel:2,slip:'A',extra:2},now)!.days).toBe(7)
  })
  it('preserves occupied slots, releases completed-only dependencies and hides incomplete forecasts', () => {
    const p = make()
    p.bindings.B = {task:'tb',state:'RUNNING',worker:'user:dev'}
    const run = () => capacitySchedule(analyzePlan(p,now).rows,0,{parallel:1},now)
    expect(run()!.slots.get('A')!.start).toBe(1)
    p.bindings.A = {task:'ta',state:'COMPLETED',business:'IN_REVIEW'}
    expect(run()!.slots.get('C')!.start).toBe(2)
    p.spec.nodes[2]!.policy = 'completed'
    expect(run()!.slots.get('C')!.start).toBe(1)
    p.bindings.A = {restricted:true}
    expect(run()).toBeUndefined()
    expect(() => reusableSpec(p)).toThrow('受限')
  })
  it('infers missing estimates only from completed, accepted, same-skill run pairs', () => {
    const p = make()
    const events: PlanEvent[] = []
    for (const id of ['A','B']) {
      p.bindings[id] = {task:id,state:'COMPLETED',business:'DONE',run:'run'+id,attempt:2}
      const event = {task:id,run:'run'+id,attempt:2,actor:'dev'}
      events.push({...event,key:'created'+id,kind:'run_created',at:'2026-12-01T00:00:00Z'},
        {...event,key:'result'+id,kind:'execution_result',state:'COMPLETED',at:'2026-12-03T02:00:00Z'})
    }
    p.spec.nodes[2]!.days = 0
    const calculate = () => {
      const rows = analyzePlan(p,now).rows
      return capacitySchedule(rows,1,{parallel:2},now,durationHistory(rows,{events,mode:'latest',added:0}))
    }
    expect(calculate()?.slots.get('C')).toMatchObject({end:3,samples:2})
    events[0]!.run='old'
    expect(calculate()).toBeUndefined()
    events[0]!.run='runA'
    p.spec.nodes[0]!.skills=['unrelated']
    expect(calculate()).toBeUndefined()
  })
  it('ranks admissible candidates by load, visible skill outcomes and comparable cost', () => {
    const p = make()
    p.bindings.A={task:'a',worker:'workerA',cost:8,state:'COMPLETED',business:'DONE'}
    p.bindings.B={task:'b',worker:'workerB',cost:2,state:'COMPLETED',business:'DONE'}
    p.bindings.C={task:'c',worker:'workerB',state:'FAILED',restricted:true}
    const candidates = ['workerA','workerB','workerC','workerD'].map((worker_id,i) => ({
      worker_id, display_name:worker_id, active_tasks:i===3?0:1, eligible:i!==3 }))
    const rank = () => recommendWorkers(p,p.spec.nodes[3]!,candidates)
    expect(rank().map(r=>r.worker_id)).toEqual(['workerB','workerA','workerC'])
    p.bindings.C.restricted=false
    expect(rank()[0]!.worker_id).toBe('workerA')
    candidates[2]!.active_tasks=0
    expect(rank()[0]!.worker_id).toBe('workerC')
  })
  it('copies a reusable structure without old placements or deadlines', () => {
    const p = make()
    p.bindings.A={task:'secret',run:'old'}
    const copy = reusableSpec(p)
    expect(copy.nodes[3]).toMatchObject({depends:['A','B','C'], worker:'',due:'',days:1})
    expect(JSON.stringify(copy)).not.toMatch(/private|secret|old|user:dev|2026|manager/)
    copy.nodes[0]!.criteria.push('new')
    expect(p.spec.nodes[0]!.criteria).toEqual(['通过'])
  })
  it('simulates without writing, drills into dependencies and drafts a reviewed assignment', async () => {
    const p = make(), inspect=vi.fn(),revise=vi.fn()
    const request=vi.fn().mockResolvedValue({realm:'r',user:'u',project:'p',candidates:[
      { worker_id:'user:alt',display_name:'另选',eligible:true,reason:'',active_tasks:0 }]})
    render(<PlanCalendar plan={p} baseline={undefined} activity={undefined} actor={actor} rows={analyzePlan(p).rows}
      request={request} inspect={inspect} revise={revise} />)
    fireEvent.click(screen.getByText(/模拟排期/))
    fireEvent.change(screen.getByLabelText('延期任务'),{target:{value:'A'}})
    expect(screen.getByText(/模拟结果 · 总工期 \+1 天/)).toBeTruthy()
    click('恢复当前方案'); click('全屏查看')
    expect(screen.getByRole('dialog',{name:'交付排期'})).toBeTruthy()
    click('退出全屏'); click('依赖图')
    click(/C · 任务C/); click(/C · 任务C.*查看任务/)
    expect(inspect).toHaveBeenCalledWith('C')
    expect(request).not.toHaveBeenCalled()
    click('资源'); fireEvent.click(screen.getAllByText('推荐执行者')[0]!)
    await screen.findByText(/推荐 另选/)
    click('预填负责人申请')
    expect(revise.mock.calls[0]![0].nodes[0].worker).toBe('user:alt')
    expect(p.spec.nodes[0]!.worker).toBe('user:dev')
    expect(request).toHaveBeenCalledTimes(1)
    expect(JSON.parse(request.mock.calls[0]![1].body)).toMatchObject({action:'preview',expected_user:'u',expected_realm:'r'})
  })
})

describe('portfolio pressure', () => {
  it('models queue pressure without preempting active work, rotating peers across projects', () => {
    const jobs = ['one','one','one','two'].map((project,i) => ({
      project, due:'', priority:i ? 5 : 1, queued:i>0, days:i ? 1 : 2 }))
    const single = projectQueue(jobs,1)!
    expect(single.times.get(jobs[0]!)).toEqual({start:0,end:2})
    expect(single.times.get(jobs[3]!)).toEqual({start:3,end:4})
    expect(single.times.get(jobs[2]!)).toEqual({start:4,end:5})
    expect(projectQueue(jobs,2)!.days).toBe(3)
    jobs[3]!.days=0
    expect(projectQueue(jobs,1)).toBeUndefined()
  })
  it('summarizes authorized downstream impact and assigned machines, skipping restricted work', () => {
    const p = make()
    p.bindings.A={task:'task',state:'QUEUED',worker:'agent:dev'}
    p.bindings.B={restricted:true,worker:'private',task:'hidden',cost:99,state:'COMPLETED',business:'DONE'}
    const q=make()
    q.bindings.B={task:'other',state:'RUNNING',worker:'agent:dev',node:'east'}
    const result=portfolioRows([{id:'one',name:'one',plans:[p]},{id:'two',name:'two',plans:[q]}])
    expect(result.rows[0]).toMatchObject({count:3,limited:true,done:0})
    expect(result.rows[0]!.cost).toBeUndefined()
    expect(result.suggestions[0]?.urgent).toMatchObject({project:'one',node:'A',downstream:2})
    expect(result.machines[0]?.worker).toBe('east')
    expect(JSON.stringify(result)).not.toMatch(/private|hidden/)
  })
  it('batches at most 12 projects, and falls back to scoped pages only for oversized batches', async () => {
    const projects=Array.from({length:13},(_,i)=>({id:'project'+i,name:'P'+i,status:'active'}))
    const request=vi.fn(async (path:string) => {
      if (path.includes('/directory')) return {projects,viewer:actor,offset:0,total:13,hasMore:false,portfolio_batch:true}
      if (path.includes('/summary')) {
        const ids=new URL(path,'https://local').searchParams.getAll('project')
        if(ids.length===1)return {user:'u',realm:'r',paginate:true}
        return {user:'u',realm:'r',paginate:false,projects:ids.map(id=>({id,count:0,done:0,risks:0,limited:false,assignments:[]}))}
      }
      return {user:'u',realm:'r',project:'project12',plans:[],more:false,role:'viewer',history:[]}
    })
    const result=await scanPortfolio(request as RemoteRequest,actor,0,true,new AbortController().signal,vi.fn())
    expect(result.rows).toHaveLength(13)
    expect(result.rows.every(r => !r.unavailable)).toBe(true)
    expect(request).toHaveBeenCalledTimes(4)
  })
})
