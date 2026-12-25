// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ManagerSettingsPanel } from '../src/client/project-manager.tsx'
import { ProjectWork } from '../src/client/project-work.tsx'
import { managerAPI, type Report } from '../src/client/manager-api.ts'
import type { RemoteRequest } from '../src/client/chat-remote-api.ts'

const scope = { project:'p', actor:{ userId:'lead',realm:'r' },editable:true }
const settings = { enabled:true,revision:2,minutes:60,escalate_hours:4,weekly:true,daily:true,hour_utc:9,weekday:5 }
const now = '2026-12-15T09:00:00Z'
const sample = (selected='latest'): Report => ({ project:'p',user:'lead',realm:'r',role:'owner',selected,
  reports:['daily:2026-12-15','weekly:2026-12-11'],generated:now,watch:{settings,checked:now,next:now},
  summary:{total:3,accepted:1,changed:2,active:1,review:1,escalated:1,risks:[
    { task:'t',title:'导出交付',since:now,escalated:true,reason:'failed' },
    { task:'u',title:'任务复核',since:now,escalated:false,reason:'overdue' },
  ]},
})
const toggle = () => { const node=screen.getByText('自动巡检与报告').parentElement! as HTMLDetailsElement;node.open=true;fireEvent(node,new Event('toggle')) }
const click = (name: string|RegExp) => fireEvent.click(screen.getByRole('button',{ name }))
afterEach(cleanup)

describe('project manager and device boundaries',()=>{
  it('edits only as owner, validates thresholds and writes the exact settings revision', async()=>{
    const post=vi.fn()
    const request:RemoteRequest=async<T,>(path:string,init?:RequestInit)=>{
      if (!init?.body) { expect(path).toMatch(/manager=config$/u);return sample() as T }
      const body=JSON.parse(String(init.body));post(body)
      return {...sample(),watch:{settings:{...body.manager,revision:3}}} as T
    }
    const ui=render(<ManagerSettingsPanel {...scope} request={request}/>);toggle()
    const threshold=await screen.findByLabelText(/持续风险升级/u)
    fireEvent.change(threshold,{target:{value:'0'}})
    expect(screen.getByRole('button',{name:'保存巡检设置'}).hasAttribute('disabled')).toBe(true)
    fireEvent.change(threshold,{target:{value:'8'}})
    fireEvent.click(screen.getByLabelText('周报'))
    expect((screen.getByLabelText('周报日期') as HTMLSelectElement).disabled).toBe(true)
    click('保存巡检设置');await screen.findByText(/已保存/u)
    expect(post).toHaveBeenCalledWith({action:'manager',expected_realm:'r',expected_user:'lead',manager:{...settings,escalate_hours:8,weekly:false}})
    ui.rerender(<ManagerSettingsPanel {...scope} request={request} editable={false}/>)
    await screen.findByText('仅项目负责人可修改。')
    expect(screen.queryByText('保存巡检设置')).toBeNull()
  })
  it('opens escalations, drafts authorized analysis, switches periods and reruns only the latest observation',async()=>{
    const analyze=vi.fn(),open=vi.fn(),post=vi.fn()
    const request:RemoteRequest=async<T,>(path:string,init?:RequestInit)=>{
      if (init?.body) post(JSON.parse(String(init.body)))
      const key=new URL(path,'https://local').searchParams.get('manager')
      return (key || init?.body ? sample(key ?? 'latest') : {...sample(),plans:[],more:false}) as T
    }
    render(<ProjectWork {...scope} request={request} analyze={analyze} open={open}/>)
    click('巡检与报告');await screen.findByText('导出交付');click(/导出交付/u);expect(open).toHaveBeenCalledWith('t')
    fireEvent.click(screen.getByLabelText('只看已升级'));expect(screen.queryByText('任务复核')).toBeNull()
    click('立即巡检');await screen.findByText('本次巡检已完成')
    expect(post).toHaveBeenCalledWith({action:'inspect',expected:2,expected_realm:'r',expected_user:'lead'})
    fireEvent.change(screen.getByLabelText('报告日期'),{target:{value:'weekly:2026-12-11'}})
    await screen.findByText('近 7 天更新');expect(screen.queryByText('立即巡检')).toBeNull()
    click('起草 AI 风险分析');expect(analyze).toHaveBeenCalledWith(expect.stringContaining('周报 · 2026-12-11'))
    expect(screen.getByRole('link',{name:'导出完整报告'}).getAttribute('download')).toContain('周报')
    expect(post).toHaveBeenCalledTimes(1)
  })
  it('keeps all authorized risks in the export but limits the draft to the first 20',async()=>{
    const analyze=vi.fn(), report=sample()
    const risks=Array.from({length:23},(_,i)=>({...report.summary.risks[0]!,task:`t${i+1}`,title:`风险条目 ${i+1}`}))
    report.summary={...report.summary,total:risks.length,escalated:risks.length,risks}
    const request:RemoteRequest=async<T,>(path:string)=>(path.includes('manager=') ? report : {...report,plans:[],more:false}) as T
    render(<ProjectWork {...scope} request={request} analyze={analyze}/>)
    click('巡检与报告');await screen.findByText('风险条目 20')
    expect(screen.queryByText('风险条目 21')).toBeNull()
    click(/更多风险/u);screen.getByText('风险条目 23');click('起草 AI 风险分析')
    const prompt=analyze.mock.calls[0]![0]
    expect(prompt).toContain('风险条目 20');expect(prompt).not.toContain('风险条目 21')
    expect(prompt).toContain('另有 3 项风险未列入草稿')
    const url=screen.getByRole('link',{name:'导出完整报告'}).getAttribute('href')!
    expect(decodeURIComponent(url)).toContain('风险条目 23')
  })
  it('clears an offline report and ignores a late reply after this device changes account',async()=>{
    let resolve!: (value:unknown)=>void,reads=0
    const request:RemoteRequest=async<T,>(path:string)=>{
      if (!path.includes('manager=')) return {...sample(),plans:[],more:false} as T
      if (++reads===1) return sample() as T
      return new Promise<T>(done=>{resolve=done as typeof resolve})
    }
    const ui=render(<ProjectWork {...scope} request={request}/>);click('巡检与报告');await screen.findByText('导出交付')
    fireEvent(window,new Event('offline'));expect(screen.queryByText('导出交付')).toBeNull()
    fireEvent(window,new Event('online'));await waitFor(()=>expect(reads).toBe(2))
    ui.rerender(<ProjectWork {...scope} request={request} actor={{realm:'r',userId:'new'}}/>)
    await act(async()=>resolve(sample()));expect(screen.queryByText('导出交付')).toBeNull()
  })
  it('rejects wrong scopes, invalid reasons, mismatched periods and pre-authorization counts', async()=>{
    const r=sample()
    for(const bad of [{user:'other'},{realm:'other'},{project:'other'},{selected:'daily:2026-12-15'},
      {summary:{...r.summary,escalated:4}},{summary:{...r.summary,risks:[{...r.summary.risks[0],reason:'__proto__'}]}}]){
      await expect(managerAPI({...scope,request:async<T,>()=>({...r,...bad}) as T},{mode:'report',selected:'latest'},new AbortController().signal)).rejects.toThrow()
    }
  })
})
