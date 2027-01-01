// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AcpSessionPanel } from '../src/client/acp-session-panel.tsx'
import { AgentDirectory } from '../src/client/agent-directory.tsx'
import { RoleRoomConversation } from '../src/client/role-room-conversation.tsx'
import { scopeKey } from '../src/client/acp-session-state.ts'
import { SmartDispatch } from '../src/client/smart-dispatch.tsx'
import { RoomTrajectory } from '../src/client/room-insights.tsx'
import type { RoomView } from '../../acp-engines/src/role-room-model.ts'

const identity = { realm:'lab', userId:'amy', projectId:'dev' }
const roles = [
  { id:'author', name:'开发者', engineId:'codex', modelId:'dev', capabilities:['backend'], instruction:'编写服务' },
  { id:'reviewer', name:'评审员', engineId:'other', modelId:'dev', capabilities:['review'], instruction:'评审代码' },
]
const engines = roles.map(role => ({ id:role.engineId, label:role.engineId, available:true, protocol:'acp',
  configModel:{ modelId:role.modelId, field:'model', path:'settings' }, adapterCapabilities:{codeEdit:true} }))
const models = { source:'config' as const, currentModelId:'dev', availableModels:[{id:'dev',name:'dev'},{id:'think-pro',name:'Think'}] }
const room: RoomView = { ...identity, id:'r', name:'前端组', roles, coordinatorId:'author', cwd:'/tmp', sessionStates:{},
  busy:false, sessionModels:{reviewer:models}, createdAt:'2026-01-01', turns:[{
    id:'t', createdAt:'2026-01-01', text:'改动接口', mode:'direct', targetRoleId:'author', state:'completed',
    steps:[{ roleId:'author', purpose:'reply', text:'done', state:'completed', engineId:'codex', modelId:'dev', modelSource:'usage', totalTokens:200, costUsd:0.04 }],
  }] }
const usage = (used = 0) => ({ identity, engines:[{ engineId:'codex', updatedAt:new Date().toISOString(),
  windows:[{label:'每周',usedPercent:used,scope:'account'}] }] })
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button',{ name })
const open = async () => {
  await waitFor(() => expect(button('智能调度').disabled).toBe(false))
  fireEvent.click(button('智能调度'))
  await screen.findByRole('button',{ name:'刷新额度' })
  return within(screen.getByRole('dialog',{name:'智能调度'}))
}
const panelProps = { identity:scopeKey(identity),kind:'session' as const, engines, disabled:false,
  targets:roles.map(role => ({id:role.id, name:role.name, engineId:role.engineId, current:role.modelId})) }

beforeEach(() => { localStorage.clear(); vi.stubGlobal('EventSource', class { addEventListener() {} close() {} }) })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear() })

it('pins the reviewer and exact offered alternative only after confirmation, without a prompt', async () => {
  const request = vi.fn(async (_path:string, _init?:RequestInit) => Response.json(usage()))
  vi.stubGlobal('fetch',request)
  const send = vi.fn(), setModel = vi.fn(async () => true)
  render(<RoleRoomConversation room={room} asks={[]} busy={false} send={send} action={vi.fn()} answer={vi.fn()} setModel={setModel} engines={engines} />)
  const text = screen.getByLabelText<HTMLTextAreaElement>('协作消息输入')
  fireEvent.change(text,{target:{value:'评审代码，保留这个草稿'}})
  const popup = await open()
  expect(popup.getByText('作者不参与本次独立评审')).toBeTruthy()
  expect(popup.getByText('与作者使用相同模型')).toBeTruthy()
  expect(popup.getByText(/200 tokens/)).toBeTruthy()
  expect(request.mock.calls[0]?.[0]).toBe('/lumo/api/acp/rooms/r/usage')
  expect(JSON.stringify(request.mock.calls)).not.toContain('保留这个草稿')
  expect(setModel).not.toHaveBeenCalled()
  fireEvent.click(button('切换模型并选中'))
  await waitFor(() => expect(screen.getByLabelText<HTMLSelectElement>('发送给角色').value).toBe('reviewer'))
  expect(setModel).toHaveBeenCalledWith('reviewer','think-pro')
  expect(text.value).toBe('评审代码，保留这个草稿')
  expect(send).not.toHaveBeenCalled()
})

it('shows per-step model, tokens and cost on the trajectory, independently of current tool settings', () => {
  render(<RoomTrajectory room={room} locate={vi.fn()} />)
  fireEvent.change(screen.getByLabelText('搜索轨迹'),{target:{value:'模型 dev'}})
  expect(screen.getByRole('button',{name:/本步 200 tokens · 本步费用 \$0.04/})).toBeTruthy()
})

it('failed switches preserve the previous addressee', async () => {
  vi.stubGlobal('fetch',async () => Response.json(usage()))
  render(<RoleRoomConversation room={room} asks={[]} busy={false} send={vi.fn()} action={vi.fn()} answer={vi.fn()} setModel={async()=>false} engines={engines} />)
  fireEvent.change(screen.getByLabelText('协作消息输入'),{target:{value:'评审代码'}})
  await open()
  fireEvent.click(button('切换模型并选中'))
  await screen.findByText(/未能应用此方案/)
  expect(screen.getByLabelText<HTMLSelectElement>('发送给角色').value).toBe('author')
})

it('refreshes account exhaustion and blocks an identity mismatch without discarding quota facts', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(usage(100)))
    .mockResolvedValueOnce(Response.json({ ...usage(), identity:{ ...identity, projectId:'other' } }))
  vi.stubGlobal('fetch',fetch)
  const apply = vi.fn()
  render(<SmartDispatch {...panelProps} task="写一个说明" apply={apply} />)
  const popup = await open()
  expect(popup.getByText(/账号额度已用尽/)).toBeTruthy()
  fireEvent.click(button('刷新额度'))
  await screen.findByText(/身份无法核对/)
  expect(button('保留当前模型').disabled).toBe(true)
  expect(apply).not.toHaveBeenCalled()
  fireEvent.click(button('关闭'))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('keeps new session task text out of account queries and session creation, then stages it as a draft', async () => {
  const request = vi.fn(async (path:string, init?: RequestInit) => {
    if (path.endsWith('/engines')) return Response.json({engines})
    if (path.endsWith('/usage')) return Response.json(usage(100))
    if (path.includes('/history')) return Response.json({events:[],seq:0})
    if (path.includes('/asks')) return Response.json({asks:[]})
    if (init?.method==='POST') return Response.json({session:{ ...identity, id:'s', engineId:'other', state:'idle',cwd:'/work' }})
    return Response.json({identity,sessions:[]})
  })
  vi.stubGlobal('fetch',request)
  render(<AcpSessionPanel defaultCwd="/work" initialEngineId="codex" />)
  await open()
  fireEvent.change(screen.getByLabelText('任务描述'),{target:{value:'不要把这段话发出去'}})
  fireEvent.click(button('采用方案'))
  await waitFor(() => expect(screen.getByLabelText<HTMLSelectElement>('选择 Agent 引擎').value).toBe('other'))
  expect(request.mock.calls.some(([,init]) => init?.method==='POST')).toBe(false)
  fireEvent.click(button('开始会话'))
  expect((await screen.findByLabelText<HTMLTextAreaElement>('发送给引擎')).value).toBe('不要把这段话发出去')
  expect(JSON.stringify(request.mock.calls)).not.toContain('不要把这段话发出去')
  expect(request.mock.calls.some(([path]) => path.endsWith('/prompt'))).toBe(false)
  await open()
  fireEvent.click(button('保留当前模型'))
  expect(screen.getByLabelText<HTMLTextAreaElement>('发送给引擎').value).toBe('不要把这段话发出去')
  expect(request.mock.calls.some(([path]) => path.endsWith('/model'))).toBe(false)
})

it('offers an exhausted session a handoff without forwarding the prompt or confirming the new topic', async () => {
  const session = {...identity, id:'original', engineId:'codex', state:'idle', cwd:'/work'}
  const request = vi.fn(async (path:string, init?: RequestInit) => {
    if (path.endsWith('/engines')) return Response.json({engines})
    if (path.endsWith('/usage')) return Response.json(usage(100))
    if (path.includes('/history')) return Response.json({events:[],seq:0})
    if (path.includes('/asks')) return Response.json({asks:[]})
    if (init?.method === 'POST') return Response.json({session})
    return Response.json({identity,sessions:[session]})
  })
  vi.stubGlobal('fetch',request)
  render(<AcpSessionPanel initialSessionId="original" />)
  fireEvent.change(await screen.findByLabelText('发送给引擎'),{target:{value:'仅供参考的未提交任务'}})
  await open()
  fireEvent.click(button('准备接续'))
  expect((await screen.findByLabelText<HTMLSelectElement>('新话题工具')).value).toBe('other')
  expect(screen.getByLabelText<HTMLTextAreaElement>('新话题摘要').value).toBe('')
  expect(button('承接摘要并创建话题').disabled).toBe(true)
  expect(JSON.stringify(request.mock.calls)).not.toContain('仅供参考的未提交任务')
  expect(request.mock.calls.some(([path]) => path.endsWith('/continue'))).toBe(false)
})

it('keeps authoring local and allows adding an Agent to an existing selection without creating a room',async () => {
  const request = vi.fn(async (path:string) => Response.json(path.endsWith('/agents') ? {identity,agents:roles.map(r=>({...identity,...r}))} : usage()))
  vi.stubGlobal('fetch',request)
  const group = vi.fn()
  render(<AgentDirectory identity={scopeKey(identity)} engines={engines} tools={vi.fn()} group={group}/>)
  fireEvent.click(await screen.findByRole('checkbox',{name:/开发者/}))
  await open()
  fireEvent.click(button('选入群组'))
  await screen.findByText('组建群组（2/6）')
  expect(group).not.toHaveBeenCalled()
  expect(request.mock.calls).toHaveLength(2)
})

it('applies local model rates and strategy only within the selected identity',async () => {
  vi.stubGlobal('fetch',async () => Response.json(usage()))
  render(<SmartDispatch {...panelProps} apply={vi.fn()} />)
  const popup = await open()
  fireEvent.click(button('成本优先'))
  fireEvent.change(popup.getAllByLabelText('输入单价')[1]!,{target:{value:'1'}})
  fireEvent.change(popup.getAllByLabelText('输出单价')[1]!,{target:{value:'3'}})
  fireEvent.click(popup.getAllByText('保存费率')[1]!)
  expect(popup.getByText('预计 $0.005')).toBeTruthy()
  const saved = localStorage.getItem('lumo.routing.v1:' + scopeKey(identity))!
  expect(JSON.parse(saved).mode).toBe('cost')
  expect(JSON.stringify(saved)).not.toContain('开发者')
  expect(localStorage.getItem('lumo.routing.v1:' + scopeKey({...identity, userId:'other'}))).toBeNull()
})
