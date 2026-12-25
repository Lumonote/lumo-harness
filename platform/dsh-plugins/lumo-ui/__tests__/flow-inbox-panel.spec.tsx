// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PersonalInboxPanel } from '../src/client/personal-inbox-panel.tsx'
const actor={realm:'realm',userId:'reviewer'}
const item={id:'flow:a:42:review',title:'审核周报',category:'approval',flowId:'a',flowName:'周报汇总',projectId:'p',runId:42,nodeId:'review',attempt:2,revision:'v2',reason:'你是此步骤指定的独立复核人'}
beforeEach(()=>vi.stubGlobal('EventSource',undefined))
afterEach(()=>{cleanup();vi.unstubAllGlobals()})
it('opens and decides an assigned run directly without access to the full execution',async()=>{
 const request=vi.fn(async(path:string,init?:RequestInit)=>{
  if(path.includes('/automation-inbox?'))return {items:[],next_cursor:''}
  if(path.includes('/flow-inbox?'))return {items:[item],next_cursor:''}
  if(path.includes('/inbox?'))return {items:[],total:0,unread:0,next_cursor:''}
  if(init?.method==='POST')return {status:'recorded'}
  if(path.endsWith('/runs'))return {runs:[]}
  if(path.endsWith('/result'))throw new Error('executor only')
  if(path.endsWith('/waiting'))return {runId:42,status:'waiting',nodes:[{nodeId:'review',attempt:2,operator:'human.approval',title:'审核周报',input:{summary:'已核对的材料'},canDecide:true}]}
  return {operators:[]}
 })
 render(<PersonalInboxPanel request={request as never} actor={actor} onOpen={vi.fn()} />)
 fireEvent.click(await screen.findByRole('button',{name:'处理待办：审核周报'}))
 fireEvent.click(await screen.findByRole('button',{name:'批准节点 review'}))
 await screen.findByText('决定已保存；等待原执行者继续流程。')
 expect(request).toHaveBeenCalledWith('/lumo/api/flows/a/runs/42/nodes/review/decision',{method:'POST',body:'{"attempt":2,"decision":"approve"}'})
 expect(screen.queryByText('executor only')).toBeNull()
})
it('clears revoked flow entries and ignores a late previous-user inbox',async()=>{
 let finish!:(value:unknown)=>void
 const request=vi.fn(async(path:string)=>path.includes('/flow-inbox?')?new Promise(resolve=>{finish=resolve}):{items:[],total:0,unread:0,next_cursor:''})
 const view=render(<PersonalInboxPanel request={request as never} actor={actor} onOpen={vi.fn()} />)
 const previous=await vi.waitFor(()=>{expect(finish).toBeTypeOf('function');return finish})
 request.mockImplementation(async(path:string)=>{if(path.includes('/flow-inbox?'))throw new Error('forbidden');return {items:[],total:0,unread:0,next_cursor:''}})
 view.rerender(<PersonalInboxPanel request={request as never} actor={{...actor,userId:'other'}} onOpen={vi.fn()} />)
 await screen.findByText('流程待办暂不可用：forbidden')
 await act(async()=>previous({items:[item],next_cursor:''}))
 expect(screen.queryByRole('button',{name:'处理待办：审核周报'})).toBeNull()
})
