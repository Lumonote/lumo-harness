// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DevelopmentTools } from '../src/client/development-tools.tsx'
import { AgentDirectory } from '../src/client/agent-directory.tsx'
import { RoleRoomSurface } from '../src/client/role-room-surface.tsx'
import { scopeKey } from '../src/client/acp-session-state.ts'
import { openAgentRoom, takeAgentRoom } from '../src/client/agent-navigation.ts'

const identity = { realm: 'local', userId: 'owner', projectId: 'project' }, key = scopeKey(identity)
const engines = [{ id: 'claude-code', label: 'Claude Code', protocol: 'acp', available: true, launchKind: 'on-demand' as const }, { id: 'codex', label: 'Codex', protocol: 'codex-app-server', available: true }, { id: 'gemini', label: 'Gemini CLI', protocol: 'acp', available: false, reason: '找不到入口' }]
const models = { source: 'config' as const, configId: 'model', currentModelId: 'small', availableModels: [{ id: 'small', name: 'Fast' }, { id: 'large', name: 'Thorough' }] }
const agents = [{ ...identity, id: 'helper', name: '助理', engineId: 'claude-code', modelId: 'large', instruction: '汇总证据' }, { ...identity, id: 'coder', name: '开发', engineId: 'codex', instruction: '实现与测试' }]
let container: HTMLDivElement, root: Root
const button = (text: string) => [...container.querySelectorAll('button')].find(b => b.textContent === text)!
const modelTrigger = () => container.querySelector<HTMLButtonElement>('[aria-label="选择模型"]')!
const change = async (label: string, value: string) => act(async () => {
  const input = container.querySelector(`[aria-label="${label}"]`) as HTMLInputElement
  const prototype = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : input.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
})
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
beforeEach(() => { localStorage.clear(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); container = document.createElement('div'); document.body.append(container); root = createRoot(container) })
afterEach(async () => { await act(async () => root.unmount()); container.remove(); takeAgentRoom(key); vi.unstubAllGlobals() })

describe('development tools, real model choices and reusable agents', () => {
  it('distinguishes a pending tool catalog from an empty result and a failed refresh', async () => {
    let finish!: (res: Response) => void
    vi.stubGlobal('fetch', vi.fn((path: string) => path.endsWith('/engines') ? new Promise<Response>(resolve => { finish = resolve }) : Promise.resolve(response({ identity, rooms: [] }))))
    await act(async () => root.render(<RoleRoomSurface embedded onClose={vi.fn()} />))
    await act(async () => button('工具与模型').click())
    expect(container.textContent).toContain('正在读取开发工具')
    await act(async () => finish(response({ engines: [] })))
    expect(container.textContent).toContain('暂无开发工具')
    await act(async () => button('新建群组').click())
    expect(container.textContent).toContain('暂无开发工具')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="重新检测群组工具"]')!.click())
    await act(async () => finish(response({ error: '工具目录不可用' }, 503)))
    expect(container.textContent).toContain('工具目录不可用')
    expect(container.textContent).not.toContain('正在读取开发工具')
    expect(container.textContent).not.toContain('暂无开发工具')
  })

  it('stops retrying when the room detail belongs to a different scope and reconnects on demand', async () => {
    const room = { ...identity, id: 'review', name: '评审团队', cwd: '/repo', roles: agents, sessionStates: {}, turns: [], coordinatorId: 'helper', busy: false }
    let lists = 0, recovered = false
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path.endsWith('/engines')) return response({ engines })
      if (path.includes('/asks')) return response({ asks: [] })
      if (path.endsWith('/rooms/review')) return response({ identity: recovered ? identity : { ...identity, projectId: 'other' }, room })
      if (++lists > 1 && !recovered) return response({ error: '多余的请求' }, 503)
      return response({ identity, rooms: [room] })
    }))
    await act(async () => root.render(<RoleRoomSurface embedded onClose={vi.fn()} />))
    expect(lists).toBe(1)
    expect(container.textContent).toContain('身份已变化')
    expect(container.textContent).not.toContain(room.name)
    recovered = true
    await act(async () => button('重新连接').click())
    expect(container.querySelector('.lumo-chat-header')?.textContent).toContain(room.name)
    expect(button('重新连接')).toBeUndefined()
  })

  it('retries a failed room read, then opens the group directory from the standalone workbench', async () => {
    const room = { ...identity, id: 'review', name: '评审团队', cwd: '/repo', roles: agents, sessionStates: {}, turns: [], coordinatorId: 'helper', busy: false }
    let attempts = 0
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path.endsWith('/engines')) return response({ engines })
      if (path.endsWith('/sessions')) return response({ identity, sessions: [] })
      if (path.includes('/asks')) return response({ asks: [] })
      if (path.endsWith('/rooms/review')) return ++attempts === 1 ? response({ error: '群组读取超时' }, 503) : response({ room, identity })
      return response({ identity, rooms: [room] })
    }))
    await act(async () => root.render(<RoleRoomSurface onClose={vi.fn()} />))
    expect(container.textContent).toContain('群组读取超时')
    expect(button('重新连接')).toBeDefined()
    await act(async () => button('重新连接').click())
    expect(container.textContent).not.toContain('群组读取超时')
    expect(container.querySelector('.lumo-chat-header')?.textContent).toContain(room.name)
    await act(async () => button('会话与群组').click())
    expect(container.querySelector('[aria-label="群组列表"]')?.textContent).toContain(room.name)
  })

  it('keeps room members visible while the saved directory is unavailable and refreshes both independently', async () => {
    const room = { ...identity, id: 'review', name: '评审团队', cwd: '/repo', roles: agents, sessionStates: {}, turns: [], coordinatorId: 'helper', busy: false }
    let ready = false
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path.endsWith('/engines')) return response({ engines })
      if (path.endsWith('/rooms/review')) return response({ identity, room })
      if (path.includes('/asks')) return response({ asks: [] })
      if (path.endsWith('/agents')) return ready ? response({ identity, agents }) : response({ error: '通讯录暂不可用' }, 503)
      return response({ identity, rooms: [room] })
    }))
    await act(async () => root.render(<RoleRoomSurface embedded onClose={vi.fn()} />))
    await act(async () => button('Agent 通讯录').click())
    expect(container.textContent).toContain('通讯录暂不可用')
    const members = container.querySelector('[aria-label="当前群组成员"]')!
    expect(members.textContent).toContain('汇总证据')
    expect(button('另存为 Agent').disabled).toBe(true)
    ready = true
    await act(async () => button('刷新通讯录').click())
    expect(container.textContent).not.toContain('通讯录暂不可用')
    expect(container.querySelectorAll('.lumo-agent-check')).toHaveLength(2)
    await change('搜索 Agent', '实现与测试')
    expect(members.textContent).not.toContain('助理')
    expect(members.textContent).toContain('开发')
  })

  it('opens existing groups and reuses current members even when the saved directory is empty', async () => {
    const rooms = ['设计团队', '开发团队'].map((name, i) => ({ id: `team${i}`, name, cwd: '/project', busy: false }))
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/engines')) return response({ engines })
      if (path.endsWith('/sessions')) return response({ sessions: [], identity })
      if (path.endsWith('/agents')) return response({ agents: [], identity })
      if (path.includes('/asks')) return response({ asks: [] })
      const match = rooms.find(r => path.endsWith('/' + r.id))
      if (match) return response({ identity, room: { ...identity, ...match, roles: agents, sessionStates: {}, turns: [], coordinatorId: 'helper' } })
      return response({ rooms, identity })
    })
    vi.stubGlobal('fetch', request)
    await act(async () => root.render(<RoleRoomSurface embedded onClose={vi.fn()} />))
    await act(async () => button('群组').click())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="切换到开发团队"]')!.click())
    expect(container.querySelector('.lumo-chat-header')?.textContent).toContain('开发团队')
    await act(async () => button('Agent 通讯录').click())
    const roster = container.querySelector('[aria-label="当前群组成员"]')!
    expect(roster.textContent).toContain('助理')
    await act(async () => button('另存为 Agent').click())
    expect(container.querySelector<HTMLInputElement>('[aria-label="Agent 名称"]')?.value).toBe('助理')
    expect(request.mock.calls.every(([, init]) => init?.method !== 'POST')).toBe(true)
    await act(async () => button('返回对话').click())
    expect(container.querySelector('.lumo-chat-header')?.textContent).toContain('开发团队')
  })
  it('preserves the unfinished group while checking tools and filters tool details with the list', async () => {
    vi.stubGlobal('fetch', vi.fn(async (path: string) => response(path.endsWith('/engines') ? { engines } : { rooms: [], sessions: [], identity })))
    await act(async () => root.render(<RoleRoomSurface embedded onClose={vi.fn()} />))
    await act(async () => button('新建群组').click())
    await change('团队名称', '交付小组')
    await act(async () => button('工具与模型').click())
    await change('搜索开发工具', 'gemini')
    expect(container.querySelector('.lumo-dev-detail')?.textContent).toContain('Gemini CLI')
    await change('搜索开发工具', 'not-found')
    expect(container.querySelector('.lumo-dev-detail')).toBeNull()
    await act(async () => button('返回建群').click())
    expect(container.querySelector<HTMLInputElement>('[aria-label="团队名称"]')?.value).toBe('交付小组')
  })
  it('selects asynchronously detected tools and carries the chosen model to both entry points', async () => {
    const request = vi.fn(async () => response({ models, identity })), create = vi.fn(), session = vi.fn()
    vi.stubGlobal('fetch', request)
    const view = (available = engines) => <DevelopmentTools engines={available} identity={key} refresh={vi.fn()} createAgent={create} openSession={session} />
    await act(async () => root.render(view([])))
    await act(async () => root.render(view()))
    expect(container.textContent).toContain('适配器按需启动'); expect(request).not.toHaveBeenCalled()
    expect([...container.querySelectorAll('.lumo-dev-catalog [data-engine-logo]')].map(mark => mark.getAttribute('data-engine-logo'))).toEqual(['deepseek', 'claude-code', 'codex', 'gemini', 'claude-code'])
    expect(container.querySelector('.lumo-dev-detail [data-engine-logo]')?.getAttribute('data-engine-logo')).toBe('claude-code')
    await change('工具工作区目录', '/workspace'); await act(async () => modelTrigger().click())
    expect(request.mock.calls[0]?.[0]).toContain('/claude-code/models')
    await change('模型', 'large')
    await act(async () => button('用此工具创建 Agent').click()); expect(create).toHaveBeenCalledWith({ engineId: 'claude-code', modelId: 'large' })
    await act(async () => button('打开独立会话').click()); expect(session).toHaveBeenCalledWith('claude-code', '/workspace', 'large')
  })
  it('discards a late model response after switching tools and hides launch actions until installed', async () => {
    let done!: (value: Response) => void
    const request = vi.fn((_path: string, _init?: RequestInit) => new Promise<Response>(resolve => { done = resolve }))
    vi.stubGlobal('fetch', request)
    await act(async () => root.render(<DevelopmentTools engines={engines} identity={key} refresh={vi.fn()} createAgent={vi.fn()} openSession={vi.fn()} />))
    await change('工具工作区目录', '/workspace'); await act(async () => modelTrigger().click())
    const tool = (id: string) => container.querySelector<HTMLButtonElement>(`.lumo-dev-catalog [data-engine-logo="${id}"]`)!.closest('button')!
    await act(async () => tool('codex').click())
    expect(container.querySelector('.lumo-dev-detail [data-engine-logo]')?.getAttribute('data-engine-logo')).toBe('codex')
    expect(request.mock.calls[0]![1]!.signal?.aborted).toBe(true)
    await act(async () => done(response({ models, identity })))
    expect(container.textContent).not.toContain('Thorough')
    await act(async () => tool('gemini').click())
    expect(container.querySelector('.lumo-dev-detail .lumo-model-load')).toBeNull()
    expect(container.querySelector('.lumo-dev-detail')?.textContent).not.toContain('用此工具创建 Agent')
    expect(container.textContent).toContain('找不到入口')
  })
  it.each([null, 'foreign'] as const)('handles absent capabilities or identity changes without showing invented models (%s)', async mode => {
    vi.stubGlobal('fetch', vi.fn(async () => response({ models: mode === null ? null : models, identity: mode === 'foreign' ? { ...identity, userId: 'other' } : identity })))
    await act(async () => root.render(<DevelopmentTools engines={engines} identity={key} refresh={vi.fn()} createAgent={vi.fn()} openSession={vi.fn()} />))
    await change('工具工作区目录', '/workspace'); await act(async () => modelTrigger().click())
    expect(container.textContent).toContain(mode === null ? '未提供模型列表' : '身份已变化')
    expect(container.textContent).not.toContain('Thorough')
  })
  it('edits real model choices directly in the directory and preserves group-member configuration', async () => {
    const group = vi.fn(), request = vi.fn(async (path: string, init?: RequestInit) => path.endsWith('/models') ? response({ models, identity })
      : init?.method === 'POST' ? response({ agent: { ...JSON.parse(init.body as string), ...identity }, identity }) : response({ agents, identity }))
    vi.stubGlobal('fetch', request)
    await act(async () => root.render(<AgentDirectory engines={engines} identity={key} group={group} tools={vi.fn()} />))
    expect([...container.querySelectorAll('.lumo-agent-check [data-engine-logo]')].map(mark => mark.getAttribute('data-engine-logo'))).toEqual(['claude-code', 'codex'])
    await act(async () => button('编辑').click())
    await change('工具工作区目录', '/workspace'); await act(async () => modelTrigger().click()); await change('模型', 'small')
    await act(async () => button('保存 Agent').click())
    const saved = request.mock.calls.find(([path, init]) => path === '/lumo/api/acp/agents' && init?.method === 'POST')!
    expect(JSON.parse(saved[1]!.body as string)).toMatchObject({ id: 'helper', modelId: 'small', instruction: '汇总证据' })
    await act(async () => container.querySelectorAll<HTMLInputElement>('input[type=checkbox]').forEach(input => input.click()))
    await act(async () => button('组建群组（2/6）').click())
    expect(group).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ id: 'helper', modelId: 'small' }), expect.objectContaining({ id: 'coder' })]))
  })
  it('creates a group from saved agents without discarding selected model or provenance', async () => {
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith('/engines')) return response({ engines })
      if (path.endsWith('/sessions')) return response({ sessions: [], identity })
      if (path.endsWith('/agents')) return response({ agents, identity })
      if (path.endsWith('/rooms') && init?.method === 'POST') return response({ room: { ...JSON.parse(init.body as string), ...identity, sessionStates: {}, turns: [], busy: false }, identity })
      return response({ rooms: [], identity })
    })
    vi.stubGlobal('fetch', request)
    await act(async () => root.render(<RoleRoomSurface onClose={vi.fn()} />))
    await act(async () => button('Agent 通讯录').click())
    await act(async () => container.querySelectorAll<HTMLInputElement>('input[type=checkbox]').forEach(input => input.click()))
    await act(async () => button('组建群组（2/6）').click())
    await change('协作工作区目录', '/workspace'); await act(async () => button('创建协作房间').click())
    const created = request.mock.calls.find(([path, init]) => path.endsWith('/rooms') && init?.method === 'POST')!
    expect(JSON.parse(created[1]!.body as string)).toMatchObject({ coordinatorId: 'helper', roles: [expect.objectContaining({ id: 'helper', agentId: 'helper', modelId: 'large' }), expect.objectContaining({ id: 'coder', agentId: 'coder' })] })
    expect(request.mock.calls.some(([path, init]) => path.endsWith('/sessions') && init?.method === 'POST')).toBe(false)
  })
  it('clears saved member drafts when identity changes, including a group not yet created', async () => {
    let current = identity
    vi.stubGlobal('fetch', vi.fn(async (path: string) => response(path.endsWith('/engines') ? { engines } : path.endsWith('/agents') ? { agents, identity: current } : { rooms: [], identity: current })))
    await act(async () => root.render(<RoleRoomSurface onClose={vi.fn()} />)); await act(async () => button('Agent 通讯录').click())
    await act(async () => container.querySelectorAll<HTMLInputElement>('input[type=checkbox]').forEach(input => input.click()))
    await act(async () => button('组建群组（2/6）').click())
    expect((container.querySelector('[aria-label="角色 1 名称"]') as HTMLInputElement).value).toBe('助理')
    current = { ...identity, userId: 'other' }; await act(async () => window.dispatchEvent(new Event('focus')))
    expect(container.querySelector('[aria-label="角色 1 名称"]')).toBeNull()
    await act(async () => button('新建对话').click()); await act(async () => button('Bot / Agent 协作群组').click())
    expect((container.querySelector('[aria-label="角色 1 名称"]') as HTMLInputElement).value).toBe('个人助理')
    expect(container.textContent).not.toContain('large')
  })
  it('consumes group navigation once and rejects targets from another identity', () => {
    openAgentRoom('team', key); expect(takeAgentRoom(key)).toBe('team'); expect(takeAgentRoom(key)).toBeUndefined()
    openAgentRoom('team', key); expect(takeAgentRoom(scopeKey({ ...identity, userId: 'other' }))).toBeUndefined()
    expect(takeAgentRoom(key)).toBeUndefined()
  })
})
