// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { forecastTokens } from '../src/client/budget-forecast.tsx'
import { compareModels } from '../src/client/model-comparison.tsx'
import type { Deployment } from '../src/client/model-operations-panel.tsx'
import { indexIssues, verifyExcerpts } from '../src/client/knowledge-checks.tsx'
import { validatePlanSpec } from '../src/client/project-plan.ts'
import { samplePlan } from '../src/client/project-sample.ts'
import { diagnose, DiagnosticPanel, WorkbenchGuide } from '../src/client/workbench-guide.tsx'
import { visiblePoll } from '../src/client/visible-poll.ts'
import type { KnowledgeResult, Overview } from '../src/client/surface-types.ts'

afterEach(()=>{cleanup(); vi.unstubAllGlobals(); localStorage.clear()})

it('measures budget runway against the balance and overdraft without counting missing values as zero',()=>{
  const balance = { total:140, remaining:100, overdraft:10, softLimit:100 }
  expect(forecastTokens(balance,20,2)?.state).toBe('预计在预算内')
  expect(forecastTokens(balance,20,3)).toMatchObject({use:60,daysLeft:5,after:40,state:'将触及软限额'})
  expect(forecastTokens(balance,20,5)?.state).toBe('将进入透支区间')
  expect(forecastTokens({...balance, remaining:-5},5,1)?.state).toBe('达到或超过硬上限')
  for (const value of [0,-5,0.5,Number.MAX_SAFE_INTEGER,NaN]) expect(forecastTokens(balance,value,7)).toBeUndefined()
  expect(forecastTokens(balance,5,366)).toBeUndefined()
})

it('sorts by deployment observations with unsampled models after genuine zero-percent success',()=>{
  const row = {id:'a',capabilities:['vision'],priceInPerMtok:1,priceOutPerMtok:2,latencyMs:null} as Deployment
  const rows = [row,{...row,id:'b',latencyMs:25,outcomeSuccesses:0,outcomeFailures:1},
    {...row,id:'c',latencyMs:50,outcomeSuccesses:3,outcomeFailures:1,capabilities:['tools']}]
  const result = compareModels(rows,1000,500,'reliability','')
  expect(result.map(i=>i.d.id)).toEqual(['c','b','a'])
  expect(result[0]).toMatchObject({samples:4,reliability:0.75,cost:0.002})
  expect(result[2]?.reliability).toBeUndefined()
  expect(compareModels(rows,1000,500,'latency','vision').map(i=>i.d.id)).toEqual(['b','a'])
  expect(compareModels(rows,-1,100,'cost','')[0]?.cost).toBeUndefined()
})

const source = {docId:'doc',sourceVersion:1,title:'说明',space:'docs',realm:'r',chunkCount:1,embeddingModel:'emb',updatedAt:''}
it('checks chunk and extraction problems, and verifies only current accessible source versions',async()=>{
  const issues = indexIssues([{...source,chunkCount:0,embeddingModel:''}],[{filename:'a',ocrState:'failed',extractionState:'failed'} as never])
  expect(issues).toHaveLength(4)
  const hit = {docId:'doc',sourceVersion:1,text:'引用',score:0.7}
  const result: KnowledgeResult = {scope:'published',query:'q',hits:[hit,{...hit,sourceVersion:2},{...hit,text:'错字'},{...hit,docId:'unauthorized'}]}
  const read = vi.fn(async()=>({doc:source,chunks:[{text:'这里是引用',metadata:{}}]}))
  expect(await verifyExcerpts(result,[source],'docs',new AbortController().signal,read)).toEqual({matched:1,stale:1,mismatch:1,unknown:1})
  expect(read).toHaveBeenCalledTimes(1)
  expect((await verifyExcerpts(result,[source],'restricted',new AbortController().signal,read)).unknown).toBe(4)
  expect(read).toHaveBeenCalledTimes(1)
  expect((await verifyExcerpts(result,[source],'docs',new AbortController().signal,async()=>{throw Error()})).unknown).toBe(4)
})

it('never reads more than three excerpts concurrently and aborts when the user leaves',async()=>{
  let active=0, peak=0
  const docs = Array.from({length:8},(_,i)=>({...source,docId:'d'+i}))
  const result: KnowledgeResult = {scope:'published',query:'q',hits:docs.map(doc=>({...doc,text:'a',score:1}))}
  const read = async(id:string) => {
    peak = Math.max(peak,++active)
    await Promise.resolve()
    active--
    return {doc:{...source,docId:id},chunks:[{text:'abc',metadata:{}}]}
  }
  const controller = new AbortController()
  expect((await verifyExcerpts(result,docs,'',controller.signal,read)).matched).toBe(8)
  expect(peak).toBe(3)
  controller.abort()
  await expect(verifyExcerpts(result,docs,'',controller.signal,read)).rejects.toThrow()
})

it('validates an editable sample plan and protects existing conversation drafts',async()=>{
  const plan = samplePlan()
  validatePlanSpec(plan)
  expect(plan.nodes[3]?.depends).toEqual(['B','C'])
  const bridge = { getDraft:vi.fn(()=> '草稿'), setDraft:vi.fn(), submit:vi.fn() }
  render(<WorkbenchGuide local bridge={bridge}/>)
  fireEvent.click(screen.getByText('首次使用 · 快速开始'))
  fireEvent.click(await screen.findByText(/查看示例项目/))
  fireEvent.click(screen.getByText('放入对话草稿'))
  expect(bridge.setDraft).not.toHaveBeenCalled()
  bridge.getDraft.mockReturnValue('')
  fireEvent.click(screen.getByText('放入对话草稿'))
  expect(bridge.setDraft).toHaveBeenCalledWith(expect.stringContaining('提交复盘报告'))
  expect(bridge.submit).not.toHaveBeenCalled()
})

it('reports missing cluster data separately from local mode without echoing service errors',()=>{
  const info = { deployment:{mode:'cluster'}, services:{governance:{ok:false,status:403,error:'secret'}} } as unknown as Overview
  const result=diagnose(info)
  expect(result.issues).toHaveLength(3)
  expect(result.issues.join()).not.toContain('secret')
  expect(diagnose({deployment:{mode:'local'},services:{}} as Overview).issues).toEqual([])
})

it('ignores a delayed diagnostic after desktop exit and recovers with only GET reads',async()=>{
  let finish!: (value: Response) => void
  const fetch = vi.fn().mockReturnValueOnce(new Promise<Response>(resolve=>{finish=resolve}))
    .mockResolvedValueOnce(Response.json({deployment:{mode:'local',storage:'sqlite'}}))
  vi.stubGlobal('fetch',fetch)
  render(<DiagnosticPanel/>)
  fireEvent.click(screen.getByText('运行环境自检'))
  const notify = (status:string)=>window.dispatchEvent(new CustomEvent('lumo:runtime-status',{detail:{status}}))
  await act(async()=>{notify('exited'); finish(Response.json({deployment:{mode:'local',storage:'stale'}}))})
  expect(screen.getByText(/本机运行时已退出/)).toBeTruthy()
  await act(async()=>{notify('ready')})
  expect(screen.getByText(/sqlite/)).toBeTruthy()
  expect(fetch.mock.calls.map(([,v])=>v.method??'GET')).toEqual(['GET','GET'])
  expect(fetch.mock.calls[0]?.[1].signal.aborted).toBe(true)
})

it('coalesces wake reads and unsubscribes after closing',async()=>{
  const read = vi.fn(async()=>true)
  const ready = ()=>window.dispatchEvent(new CustomEvent('lumo:runtime-status',{detail:{status:'ready'}}))
  const stop = visiblePoll(read,60000)
  await act(async()=>{ready()})
  expect(read).toHaveBeenCalledTimes(1)
  await act(async()=>{ready();ready()})
  expect(read).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new CustomEvent('lumo:runtime-status',{detail:{status:'offline'}}))
  window.dispatchEvent(new Event('online'))
  expect(read).toHaveBeenCalledTimes(2)
  stop()
  ready()
  expect(read).toHaveBeenCalledTimes(2)
})
