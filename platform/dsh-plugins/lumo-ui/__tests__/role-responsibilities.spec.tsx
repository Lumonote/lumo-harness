// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RoleRoomCreate } from '../src/client/role-room-create.tsx'
import { AgentDirectory } from '../src/client/agent-directory.tsx'
import { RoleRoomConversation } from '../src/client/role-room-conversation.tsx'
import { scopeKey } from '../src/client/acp-session-state.ts'
import type { RoomView } from '../../acp-engines/src/role-room-model.ts'

const identity = { realm: 'local', userId: 'owner' }, engines = [{ id: 'codex', label: 'Codex', protocol: 'codex-app-server', available: true }]
const agents = [{ ...identity, id: 'worker', name: '分析员', engineId: 'codex', modelId: 'chosen', instruction: '保留我写的职责', capabilities: ['数据分析'] }]
const field = (label: string) => screen.getByLabelText(label) as HTMLTextAreaElement
const room: RoomView = { ...identity, id: 'room', name: '团队', cwd: '/workspace', coordinatorId: 'reviewer', createdAt: '2026-11-30T00:00:00Z', busy: false, turns: [], sessionStates: {}, roles: [
  agents[0]!, { id: 'reviewer', name: '评审', engineId: 'codex', instruction: '核对证据', capabilities: ['review'] },
] }
beforeEach(() => { localStorage.clear(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true) })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('concise role templates and custom capabilities', () => {
  it('previews templates without overwriting a saved role, then applies capabilities and allows editing', () => {
    render(<RoleRoomCreate engines={engines} busy={false} initialAgents={[agents[0]!, { ...agents[0]!, id: 'other', name: '另一位' }]} create={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('角色 1 职责模板'), { target: { value: 'reviewer' } })
    expect(field('角色 1 职责').value).toBe('保留我写的职责')
    fireEvent.click(screen.getByRole('button', { name: '角色 1 应用模板' }))
    expect(field('角色 1 职责').value).toContain('验收')
    expect(field('角色 1 职责').value.length).toBeLessThanOrEqual(200)
    expect((screen.getByLabelText('角色 1 能力：评审') as HTMLInputElement).checked).toBe(true)
    expect(field('角色 1 名称').value).toBe('分析员')
    fireEvent.change(field('角色 1 职责'), { target: { value: '只核对关键证据。' } })
    expect(field('角色 1 职责').value).toBe('只核对关键证据。')
    expect(screen.getAllByText('模型：chosen · 可在连接后调整', { selector: 'small' })).toHaveLength(2)
  })

  it('adds, deselects and reselects a custom capability, shares it with other roles and prevents Enter from submitting', () => {
    const create = vi.fn()
    render(<RoleRoomCreate engines={engines} busy={false} create={create} />)
    fireEvent.click(screen.getByText('高级配置：成员、工具与外观'))
    const name = screen.getByLabelText('角色 1 能力：自定义名称')
    fireEvent.change(name, { target: { value: '数据分析' } }); fireEvent.keyDown(name, { key: 'Enter' })
    expect(create).not.toHaveBeenCalled()
    expect((screen.getByLabelText('角色 1 能力：数据分析') as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByLabelText('角色 1 能力：数据分析'))
    expect((screen.getByLabelText('角色 1 能力：数据分析') as HTMLInputElement).checked).toBe(false)
    fireEvent.click(screen.getByLabelText('角色 1 能力：数据分析'))
    fireEvent.click(screen.getByLabelText('角色 2 能力：数据分析'))
    expect((screen.getByLabelText('角色 2 能力：数据分析') as HTMLInputElement).checked).toBe(true)
    fireEvent.change(name, { target: { value: '<invalid>' } }); fireEvent.click(screen.getByRole('button', { name: '角色 1 能力：添加自定义能力' }))
    expect(screen.getByRole('alert').textContent).toContain('能力')
  })

  it('retains a saved custom choice after deselection and preserves unsaved room edits when the member panel closes', () => {
    render(<RoleRoomConversation room={room} asks={[]} busy={false} send={vi.fn()} action={vi.fn()} answer={vi.fn()} workflowAction={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '群组成员' }))
    fireEvent.click(screen.getByLabelText('分析员 能力：数据分析'))
    expect((screen.getByLabelText('分析员 能力：数据分析') as HTMLInputElement).checked).toBe(false)
    fireEvent.click(screen.getByLabelText('分析员 能力：数据分析'))
    fireEvent.change(field('分析员 职责'), { target: { value: '保留未保存的职责修改。' } })
    fireEvent.click(screen.getByRole('button', { name: '关闭侧栏' }))
    fireEvent.click(screen.getByRole('button', { name: '群组成员' }))
    expect(field('分析员 职责').value).toBe('保留未保存的职责修改。')
    expect((screen.getByLabelText('分析员 能力：数据分析') as HTMLInputElement).checked).toBe(true)
  })

  it('saves edited template text and custom capabilities in the reusable Agent', async () => {
    const request = vi.fn(async (_path: string, init?: RequestInit) => Response.json(init?.method === 'POST' ? { agent: { ...JSON.parse(init.body as string), ...identity }, identity } : { agents, identity }))
    vi.stubGlobal('fetch', request)
    render(<AgentDirectory engines={engines} identity={scopeKey(identity)} group={vi.fn()} tools={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole('button', { name: '编辑' })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    fireEvent.change(screen.getByLabelText('Agent 职责模板'), { target: { value: 'engineer' } })
    fireEvent.click(screen.getByRole('button', { name: 'Agent 应用模板' }))
    fireEvent.change(field('Agent 职责'), { target: { value: '先复现根因，再验证最小修改。' } })
    fireEvent.change(screen.getByLabelText('Agent 能力：自定义名称'), { target: { value: '数据分析' } })
    fireEvent.click(screen.getByRole('button', { name: 'Agent 能力：添加自定义能力' }))
    fireEvent.click(screen.getByRole('button', { name: '保存 Agent' }))
    await waitFor(() => expect(request.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true))
    const saved = JSON.parse(request.mock.calls.find(([, init]) => init?.method === 'POST')![1]!.body as string)
    expect(saved).toMatchObject({ name: '分析员', engineId: 'codex', modelId: 'chosen', instruction: '先复现根因，再验证最小修改。', capabilities: ['general', 'testing', '数据分析'] })
  })

  it('edits existing room duties and capabilities together and blocks edits during execution', async () => {
    const action = vi.fn(async () => true), props = { room, asks: [], busy: false, send: vi.fn(), action: vi.fn(), answer: vi.fn(), workflowAction: action }
    const view = render(<RoleRoomConversation {...props} />)
    fireEvent.click(screen.getByRole('button', { name: '群组成员' }))
    fireEvent.change(field('分析员 职责'), { target: { value: '用原始数据复核结论。' } })
    fireEvent.click(screen.getByLabelText('分析员 能力：测试'))
    fireEvent.click(screen.getByRole('button', { name: '保存角色职责与能力', hidden: true }))
    await waitFor(() => expect(action).toHaveBeenCalledWith({ action: 'roles', roles: [
      { id: 'worker', instruction: '用原始数据复核结论。', capabilities: ['数据分析', 'testing'] },
      { id: 'reviewer', instruction: '核对证据', capabilities: ['review'] },
    ] }))
    view.rerender(<RoleRoomConversation {...props} room={{ ...room, busy: true }} />)
    expect(field('分析员 职责').disabled).toBe(true)
    expect((screen.getByRole('button', { name: '保存角色职责与能力', hidden: true }) as HTMLButtonElement).disabled).toBe(true)
    expect(within(screen.getByRole('complementary', { name: '群组成员' })).getAllByText('数据分析').length).toBeGreaterThan(0)
  })
})
