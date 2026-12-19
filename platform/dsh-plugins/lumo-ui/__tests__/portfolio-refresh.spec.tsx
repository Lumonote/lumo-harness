// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ApiError } from '../src/client/api.ts'
import type { RemoteRequest } from '../src/client/chat-remote-api.ts'
import { readPortfolioBatch, type PortfolioCache } from '../src/client/portfolio-batch.ts'
import { portfolioHistory, portfolioScope } from '../src/client/portfolio-trend.tsx'
import { ProjectPortfolio, scanPortfolio, type PortfolioSummary } from '../src/client/project-portfolio.tsx'

const actor = {realm:'r',userId:'u'}
const environment = 'a'.repeat(64)
const directory = (ids:string[]) => ({
  projects:ids.map(id=>({id,name:'项目'+id,status:'active'})),
  viewer:actor, offset:0, total:ids.length, hasMore:false, portfolio_batch:true, portfolio_scope:environment,
})
const row = (id:string,count:number) => ({id,count,done:0,risks:0,limited:false,assignments:[]})
const signal = () => new AbortController().signal
const cache = (previous:PortfolioCache=new Map()) => ({previous,current:new Map(),environment})
const batch = {realm:'r',user:'u',paginate:false,snapshot:'b'.repeat(64)}
const first = {...batch,paginate:true,next_cursor:'page-2'}
const params = (path:string) => new URL(path,'https://local').searchParams

afterEach(()=>{cleanup(); localStorage.clear(); vi.restoreAllMocks()})

it.each([48,49])('uses one directory and one summary per 48 plans for %i plans, including refresh',async count=>{
  const ids = Array.from({length:12},(_,i)=>'project'+i)
  const request = vi.fn(async(path:string)=>{
    if (path.includes('/directory')) return directory(ids)
    expect(path).toContain('/portfolio/summary?')
    const query = params(path)
    expect(query.getAll('project')).toEqual(ids)
    const last = query.get('cursor') === 'page-2'
    const meta = last ? {...batch,snapshot:'c'.repeat(64)} : count===49 ? first : batch
    if (query.has('known')) {
      expect(query.get('known')).toBe(meta.snapshot)
      return {...meta,unchanged:true}
    }
    return {...meta,projects:ids.map((id,i)=>row(id,last ? Number(i===11) : 4))}
  })
  const initial = cache()
  const scan = (pages:ReturnType<typeof cache>)=>scanPortfolio(request as RemoteRequest,actor,0,false,signal(),vi.fn(),pages)
  const result = await scan(initial)
  const reads = count===48 ? 2 : 3
  expect(request).toHaveBeenCalledTimes(reads)
  expect(result.rows.reduce((n,r)=>n+r.count,0)).toBe(count)
  expect(initial.current.size).toBe(reads-1)
  expect((await scan(cache(initial.current))).rows).toEqual(result.rows)
  expect(request).toHaveBeenCalledTimes(reads*2)
  expect(request.mock.calls.slice(reads+1).every(([path])=>params(path).has('known'))).toBe(true)
})

it('does not reuse page data after a scope change, denied continuation, or invalid cursor',async()=>{
  const projects = directory(['p']).projects
  const initial = cache()
  const read = (request:RemoteRequest, refresh:ReturnType<typeof cache>) => readPortfolioBatch(request,actor,projects,signal(),refresh)
  const page = {...first,projects:[row('p',1)]}
  const denied = vi.fn().mockResolvedValueOnce(page).mockRejectedValueOnce(new ApiError(403,{},'forbidden'))
  expect(await read(denied,initial)).toBeUndefined()
  expect(initial.current.size).toBe(0)
  await expect(read(vi.fn().mockResolvedValue(page),initial)).rejects.toThrow('分页')
  expect(initial.current.size).toBe(0)
  await read(vi.fn().mockResolvedValue({...batch,projects:page.projects}),initial)
  const changed = vi.fn().mockResolvedValue({...batch,unchanged:true})
  await expect(read(changed,{...cache(initial.current),environment:'c'.repeat(64)})).rejects.toThrow('版本')
  expect(params(changed.mock.calls[0]![0]).has('known')).toBe(false)
  await expect(read(vi.fn().mockResolvedValue({...batch,unchanged:'yes'}),cache(initial.current))).rejects.toThrow('分页')
  await expect(read(vi.fn().mockResolvedValue({...batch,user:'other',unchanged:true}),cache(initial.current))).rejects.toThrow('账号')
})

function active(id:string,queued:boolean) {
  return {...row(id,1),assignments:[{
    plan:'plan-'+id,node:'A',title:'私有标题'+id,worker:'user:w',priority:queued ? 9 : 2,due:'',
    state:queued ? 'QUEUED' : 'RUNNING',days:2,downstream:queued ? 1 : 0,
  }]}
}
const snapshot = (restricted=false) => ({...batch,projects:[active('p',false),restricted ? {...row('q',0),limited:true} : active('q',true)]})
const findText = (name:string | RegExp)=>screen.findByText(name,{}, {timeout:5000})
const until = (check:()=>unknown)=>waitFor(check,{timeout:5000})
const click = (name:string) => fireEvent.click(screen.getByText(name))
const openEditor = async()=>{
  fireEvent.click(await findText('跨项目依赖推演'))
  await findText('添加模拟依赖')
}
const draft = async()=>{
  click('项目组合与资源占用')
  await openEditor()
  fireEvent.change(screen.getByLabelText('跨项目前置任务'),{target:{value:JSON.stringify(['p','plan-p','A'])}})
  fireEvent.change(screen.getByLabelText('跨项目下游任务'),{target:{value:JSON.stringify(['q','plan-q','A'])}})
  click('添加模拟依赖')
  fireEvent.change(screen.getByLabelText('额外延误天数'),{target:{value:3}})
}
const days = ()=> (screen.getByLabelText('额外延误天数') as HTMLInputElement).value

it('keeps unsaved edits during a focus refresh, restores only the saved delay on reopen, and isolates accounts',async()=>{
  let resolve!: (value:unknown)=>void
  const pending = new Promise(r=>{resolve=r})
  const request = vi.fn().mockResolvedValueOnce(directory(['p','q'])).mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(directory(['p','q'])).mockReturnValueOnce(pending)
  const view = render(<ProjectPortfolio request={request} actor={actor} open={vi.fn()}/>)
  await draft()
  click('保存推演')
  expect(JSON.stringify(localStorage)).not.toContain('私有标题')
  fireEvent.change(screen.getByLabelText('额外延误天数'),{target:{value:5}})
  fireEvent.focus(window)
  await until(()=>expect(request).toHaveBeenCalledTimes(4))
  expect(days()).toBe('5')
  resolve({...batch,unchanged:true})
  await until(()=>expect(screen.queryByText(/更新中/)).toBeNull())
  expect(days()).toBe('5')
  click('跨项目依赖推演')
  await until(()=>expect(screen.queryByText(/预计推迟/)).toBeNull())
  await openEditor()
  expect(days()).toBe('3')
  const other = {...actor,userId:'other'}
  request.mockResolvedValueOnce({...directory(['p','q']),viewer:other}).mockResolvedValueOnce({...snapshot(),user:'other'})
  view.rerender(<ProjectPortfolio request={request} actor={other} open={vi.fn()}/>)
  expect(screen.queryByText('跨项目依赖推演')).toBeNull()
  click('项目组合与资源占用')
  await openEditor()
  expect(screen.queryByText(/预计推迟/)).toBeNull()
  expect(params(request.mock.calls[5]![0]).has('known')).toBe(false)
  fireEvent(window,new Event('offline'))
  await findText('项目组合已断开连接')
  expect(screen.queryByText('项目p')).toBeNull()
})

it('prunes inaccessible dependencies and trend data on refresh, including with the editor closed',async()=>{
  const request = vi.fn().mockResolvedValueOnce(directory(['p','q'])).mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(directory(['p','q'])).mockResolvedValueOnce(snapshot(true))
  render(<ProjectPortfolio request={request} actor={actor} open={vi.fn()}/>)
  await draft()
  click('保存推演')
  expect(localStorage.length).toBe(2)
  click('跨项目依赖推演')
  await until(()=>expect(screen.queryByText(/预计推迟/)).toBeNull())
  fireEvent.click(screen.getByLabelText('刷新项目组合'))
  await findText(/已暂停历史对比/)
  expect(localStorage.length).toBe(0)
  expect(document.body.textContent).not.toContain('私有标题q')
})

it('hides the previous environment before its replacement finishes loading and does not carry unsaved edges across clusters',async()=>{
  let resolve!: (value:unknown)=>void
  const pending = new Promise(r=>{resolve=r})
  const request = vi.fn().mockResolvedValueOnce(directory(['p','q'])).mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce({...directory(['p','q']),portfolio_scope:'d'.repeat(64)}).mockReturnValueOnce(pending)
  render(<ProjectPortfolio request={request} actor={actor} open={vi.fn()}/>)
  await draft()
  fireEvent.click(screen.getByLabelText('刷新项目组合'))
  await findText(/读取项目组合/)
  expect(document.body.textContent).not.toContain('私有标题')
  expect(params(request.mock.calls[3]![0]).has('known')).toBe(false)
  resolve(snapshot())
  await openEditor()
  expect(screen.queryByText(/预计推迟/)).toBeNull()
  expect(screen.getByText('高优先级任务等待中')).toBeTruthy()
})

it('opens both sides of a priority conflict and estimates a free slot without dispatching',async()=>{
  const request = vi.fn().mockResolvedValueOnce(directory(['p','q'])).mockResolvedValueOnce(snapshot())
  const open = vi.fn()
  render(<ProjectPortfolio request={request} actor={actor} open={open}/>)
  click('项目组合与资源占用')
  fireEvent.click(await findText('高优先级任务等待中'))
  click('核对排队任务')
  click('查看资源占用任务')
  expect(open.mock.calls).toEqual([['q','plan-q','A'],['p','plan-p','A']])
  click('试算增加名额')
  expect(screen.getByText(/增加 1 个名额可缩短 2 天/)).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(2)
})

it('keeps one sample per observed UTC day for 14 days and separates environments and project sets',()=>{
  const rows:PortfolioSummary[] = ['p','q'].map(id=>({...row(id,2),name:id,unavailable:false}))
  const key = portfolioScope(actor,environment,false,rows)!
  expect(portfolioScope(actor,environment,false,[...rows].reverse())).toBe(key)
  expect(portfolioScope(actor,environment,false,rows.slice(1))).not.toBe(key)
  expect(portfolioScope(actor,'c'.repeat(64),false,rows)).not.toBe(key)
  expect(portfolioScope(actor,undefined,false,rows)).toBeUndefined()
  const day = (n:number)=>new Date(Date.UTC(2026,11,n))
  for (const n of [1,2,5,15]) portfolioHistory(key,rows,day(n))
  rows[0]!.done=1
  const samples = portfolioHistory(key,rows,day(15))!
  expect(samples.map(s=>s.day)).toEqual(['2026-12-02','2026-12-05','2026-12-15'])
  expect(samples.at(-1)).toMatchObject({done:1,count:4})
  rows[1]!.unavailable=true
  expect(portfolioHistory(key,rows,day(15))).toEqual([])
  expect(localStorage.length).toBe(0)
})
