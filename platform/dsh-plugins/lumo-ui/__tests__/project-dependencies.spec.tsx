// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { dependencyImpact, dependencyJobs, ProjectDependencies } from '../src/client/project-dependencies.tsx'
import type { PortfolioSummary } from '../src/client/project-portfolio.tsx'

const today = new Date('2026-12-18T00:00:00Z')
const summaries = (): PortfolioSummary[] => ['A','B','C','D'].map((id,i) => ({
  id,name:id,count:1,done:0,risks:0,limited:false,unavailable:false,
  assignments:[{project:id,name:id,node:'n',plan:'p',title:'任务'+id,priority:2,worker:'user:'+id,due:'2026-12-24',state:'排队中',queued:true,days:[1,2,4,1][i]!}],
}))
afterEach(cleanup)

describe('cross-project dependency preview',()=>{
  it('takes the longest path at fan-in and counts additional delay only after slack is exhausted',()=>{
    const jobs = dependencyJobs(summaries())
    const [a,b,c,d] = [...jobs.keys()] as [string,string,string,string]
    const {effects,affected} = dependencyImpact(jobs,[[b,d],[c,d],[a,b]],a,3,today)
    expect(effects.get(d)).toMatchObject({base:{start:4,end:5},preview:{start:6,end:7},delta:2,dueRisk:false})
    expect(affected).toEqual(new Set(['A','B','D']))
    expect(dependencyImpact(jobs,[[b,d],[c,d],[a,b]],a,4,today).effects.get(d)?.dueRisk).toBe(true)
    expect(dependencyImpact(jobs,[[b,d],[c,d],[a,b]],a,1,today).effects.get(d)?.delta).toBe(0)
  })
  it('rejects duplicate, same-project, invisible and cyclic edges',()=>{
    const rows=summaries()
    rows[3]!.unavailable=true
    const jobs=dependencyJobs(rows)
    expect(jobs.size).toBe(3)
    const [a,b,c]=[...jobs.keys()] as [string,string,string]
    expect(()=>dependencyImpact(jobs,[[a,b],[a,b]],a,1,today)).toThrow('已经添加')
    expect(()=>dependencyImpact(jobs,[[a,a]],a,1,today)).toThrow('不同项目')
    expect(()=>dependencyImpact(jobs,[[a,'missing']],a,1,today)).toThrow('可见范围')
    expect(()=>dependencyImpact(jobs,[[a,b],[b,c],[c,a]],a,1,today)).toThrow('循环')
  })
  it('keeps unknown branches unresolved without discarding independent projects',()=>{
    const rows=summaries()
    rows[0]!.assignments[0]!.days=0
    const jobs=dependencyJobs(rows)
    const [a,b,c,d]=[...jobs.keys()] as [string,string,string,string]
    const {effects,affected}=dependencyImpact(jobs,[[a,b],[c,d]],c,2,today)
    expect(effects.get(b)?.preview).toBeUndefined()
    expect(affected).toEqual(new Set(['C','D']))
  })
  it('opens the exact impacted node, refuses a loop and discards the graph on close',async()=>{
    const open=vi.fn(),rows=summaries()
    const before=JSON.stringify(rows)
    const [a,b]=[...dependencyJobs(rows).keys()]
    render(<ProjectDependencies open={open} rows={rows}/>)
    const toggle=()=>fireEvent.click(screen.getByText('跨项目依赖推演'))
    toggle()
    const add=await screen.findByRole('button',{name:'添加模拟依赖'})
    fireEvent.change(screen.getByLabelText('跨项目前置任务'),{target:{value:a}})
    fireEvent.change(screen.getByLabelText('跨项目下游任务'),{target:{value:b}})
    fireEvent.click(add)
    expect(screen.getByText(/预计推迟 · 2 个项目/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('跨项目下游任务'),{target:{value:a}})
    fireEvent.click(add)
    expect(screen.getByRole('alert').textContent).toContain('循环')
    fireEvent.click(screen.getByRole('button',{name:/任务B.*推迟 1 天/}))
    expect(open).toHaveBeenCalledWith('B','p','n')
    expect(JSON.stringify(rows)).toBe(before)
    toggle()
    await waitFor(() => expect(screen.queryByText(/预计推迟/)).toBeNull())
    toggle()
    await screen.findByRole('button',{name:'添加模拟依赖'})
    expect(screen.queryByText(/预计推迟/)).toBeNull()
  })
})
