// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RoleRoomCreate } from '../src/client/role-room-create.tsx'
import { RoleRoomConversation } from '../src/client/role-room-conversation.tsx'
import { RoleRoomSurface } from '../src/client/role-room-surface.tsx'
import { availableSurfaces, navigationSurfaces, querySurface } from '../src/client/surface-navigation.ts'
import type { RoomView } from '../../acp-engines/src/role-room-model.ts'

const engines = [{ id: 'claude-code', label: 'Claude Code', protocol: 'acp', available: true, adapterCapabilities: { codeEdit: true } }, { id: 'codex', label: 'Codex', protocol: 'codex-app-server', available: true, adapterCapabilities: { codeEdit: true } }]
const room: RoomView = { id: 'room', name: '个人团队', cwd: '/workspace', realm: 'local', userId: 'me', createdAt: '2026-11-26T00:00:00Z', coordinatorId: 'assistant', busy: false,
  sessionStates: { assistant: 'idle', engineer: 'idle' }, roles: [{ id: 'assistant', name: '助理', engineId: 'claude-code', instruction: '汇总', sessionId: 's1' }, { id: 'engineer', name: '工程师', engineId: 'codex', instruction: '实现', sessionId: 's2' }], turns: [] }
let container: HTMLDivElement, root: Root
const button = (text: string) => [...container.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === text)!
const field = (label: string) => container.querySelector(`[aria-label="${label}"]`) as HTMLInputElement
const change = async (label: string, value: string) => act(async () => {
  const input = field(label)
  const prototype = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : input.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
})
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
beforeEach(() => { localStorage.clear(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); container = document.createElement('div'); document.body.append(container); root = createRoot(container) })
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); history.replaceState({}, '', '/') })

describe('role creation and multi-engine conversation', () => {
  it('accepts the first embedded toolbar selection only once the workspace identity is ready', async () => {
    let finish!: (result: Response) => void
    const loading = new Promise<Response>(resolve => { finish = resolve })
    vi.stubGlobal('fetch', async (url: string) => url.includes('/rooms?') ? loading : response({ engines }))
    await act(async () => root.render(<RoleRoomSurface embedded onClose={vi.fn()} />))
    expect(container.querySelector('.lumo-native-agent-toolbar')).toBeNull()
    await act(async () => finish(response({ rooms: [], identity: { realm: 'local', userId: 'me' } })))
    await act(async () => button('工具与模型').click())
    expect(field('开发工具与模型')).toBeTruthy()
  })

  it('keeps round boundaries when filtering repeated calls and locates the right collapsed tool group', async () => {
    const turns = ['一', '二'].map((label, index) => ({ id: `t${index}`, text: `任务${label}`, mode: 'relay' as const, state: 'completed' as const, createdAt: room.createdAt,
      steps: room.roles.map(role => ({ roleId: role.id, purpose: 'reply' as const, state: 'completed' as const, text: `回复${label}`,
        tools: Array.from({ length: 4 }, (_, i) => ({ id: `tool${i}`, title: `编辑文件${i}`, status: 'completed', startedAt: room.createdAt, added: 12, removed: 3 })),
      })) }))
    await act(async () => root.render(<RoleRoomConversation room={{ ...room, turns }} asks={[]} busy={false} send={vi.fn()} action={vi.fn()} answer={vi.fn()} />))
    await act(async () => button('轨迹').click())
    await act(async () => button('收起所有轮次').click())
    expect(field('轨迹时间线').querySelectorAll(':scope > details[open]')).toHaveLength(0)
    await act(async () => button('展开所有轮次').click())
    expect(field('轨迹时间线').querySelectorAll(':scope > details[open]')).toHaveLength(2)
    await change('筛选轨迹成员', 'engineer')
    await change('搜索轨迹', '编辑文件2')
    const results = field('轨迹时间线')
    expect(results.textContent).toContain('第 2 轮')
    expect(results.textContent).toContain('第 1 轮')
    expect(results.textContent).toContain('+12')
    expect(results.textContent).not.toContain('助理')
    expect(results.querySelectorAll('button')).toHaveLength(2)
    expect(results.querySelector('button')!.title).toContain('工程师 · 编辑文件2')
    const info = results.querySelector<HTMLDetailsElement>('.lumo-trace-more')!
    await act(async () => info.querySelector('summary')!.click())
    expect(info.open).toBe(true); expect(info.textContent).toContain('+12 · −3')
    await act(async () => results.querySelector('button')!.click())
    expect(document.activeElement?.getAttribute('data-activity-id')).toBe(JSON.stringify(['t1', 'engineer', 'tool2']))
    expect(document.activeElement?.closest('details')?.open).toBe(true)
  })

  it('shows per-member context readings including zero without inventing a room-wide token limit', async () => {
    const first = { id: 'first', mode: 'relay' as const, createdAt: room.createdAt, text: '开始', state: 'completed' as const,
      steps: room.roles.map(role => ({ roleId: role.id, purpose: 'reply' as const, state: 'completed' as const, text: '完成', ...(role.id === 'engineer' ? { contextUsage: { used: 2048, size: 8192 } } : {}) })) }
    const view = (current: RoomView) => <RoleRoomConversation room={current} asks={[]} busy={false} send={vi.fn()} action={vi.fn()} answer={vi.fn()} />
    await act(async () => root.render(view({ ...room, turns: [first] })))
    await act(async () => button('上下文').click())
    const usage = field('成员上下文用量')
    expect(usage.textContent).toContain('未上报')
    expect(usage.textContent).toContain('2,048 / 8,192')
    expect(usage.querySelectorAll('meter')).toHaveLength(1)
    expect(usage.querySelector('meter')!.getAttribute('aria-label')).toBe('工程师上下文已用 25%')
    await act(async () => root.render(view({ ...room, turns: [first, { ...first, id: 'second', steps: [{ ...first.steps[0]!, contextUsage: { used: 0, size: 32000 } }] }] })))
    expect(usage.querySelectorAll('meter')).toHaveLength(2)
    expect(usage.textContent).toContain('第 1 轮'); expect(usage.textContent).toContain('第 2 轮')
    expect(usage.textContent).toContain('0 / 32,000')
    await act(async () => button('轨迹').click())
    expect(field('轨迹时间线').textContent).toContain('2,048 / 8,192')
  })
  it('separates a live relay from the previous three rounds and only shares completed public replies', async () => {
    const history = Array.from({ length: 4 }, (_, index) => ({ id: `t${index}`, text: `历史问题${index}`, mode: 'relay' as const, createdAt: room.createdAt,
      state: 'completed' as const, steps: [{ roleId: 'assistant', purpose: 'reply' as const, state: 'completed' as const, text: '答'.repeat(2000) + '超长部分' }] }))
    const current: RoomView = { ...room, busy: true, turns: [...history, { id: 'live', text: '本轮工作', mode: 'relay', state: 'running', createdAt: room.createdAt, files: ['plan.md'], steps: [
      { roleId: 'assistant', purpose: 'reply', state: 'completed', text: '已'.repeat(2000) + '本轮结论' },
      { roleId: 'engineer', purpose: 'reply', state: 'running', text: '仍在生成' },
    ] }] }
    await act(async () => root.render(<RoleRoomConversation room={current} asks={[]} busy={false} send={vi.fn()} action={vi.fn()} answer={vi.fn()} />))
    await act(async () => button('上下文').click())
    const context = field('群组上下文')
    expect(context.textContent).toContain('历史问题1')
    expect(context.textContent).not.toContain('历史问题0')
    expect(context.textContent).not.toContain('超长部分')
    expect(context.textContent).not.toContain('仍在生成')
    const live = field('本轮共享内容')
    expect(live.textContent).toContain('本轮工作')
    expect(live.textContent).toContain('本轮结论')
    expect(live.textContent).toContain('plan.md')
    expect(field('停止协作')).toBeTruthy()
  })

  it('explains a shared question without completed answers instead of expanding an empty round', async () => {
    const current: RoomView = { ...room, turns: [{ id: 'failed', text: '检查导出', mode: 'relay', state: 'failed', createdAt: room.createdAt,
      steps: [{ roleId: 'engineer', purpose: 'reply', state: 'failed', text: '不完整的检查结果' }] }] }
    await act(async () => root.render(<RoleRoomConversation room={current} asks={[]} busy={false} send={vi.fn()} action={vi.fn()} answer={vi.fn()} />))
    await act(async () => button('上下文').click())
    const history = field('群组上下文').querySelector('details[open]')!
    expect(history.textContent).toContain('检查导出')
    expect(history.textContent).toContain('本轮没有已完成的公开答复。')
    expect(history.textContent).not.toContain('不完整的检查结果')
  })

  it('shows a searchable trajectory, links to the step and separates shared context from incomplete output', async () => {
    const error = '执行失败'
    const current: RoomView = { ...room, turns: [{ id: 'turn1', text: '核对任务', mode: 'relay', state: 'failed', createdAt: room.createdAt, error,
      skills: ['testing'], files: ['src/index.ts'], steps: [
        { roleId: 'assistant', purpose: 'reply', state: 'completed', text: '核对完毕' },
        { roleId: 'engineer', purpose: 'reply', state: 'failed', text: '未完成的答复', error,
          tools: [{ id: 'tool1', title: '编译项目', status: 'completed', startedAt: room.createdAt, result: '3 passed' }] },
      ] }] }
    await act(async () => root.render(<RoleRoomConversation room={current} asks={[]} busy={false} send={vi.fn()} action={vi.fn()} answer={vi.fn()} />))
    await change('协作消息输入', '继续检查')
    await act(async () => button('轨迹').click())
    await change('搜索轨迹', '3 passed')
    const timeline = field('轨迹时间线')
    expect(timeline.textContent).toContain('编译项目')
    expect(timeline.textContent).not.toContain('核对完毕')
    await act(async () => timeline.querySelector('button')!.click())
    expect(document.activeElement?.classList.contains('lumo-room-tool')).toBe(true)
    await act(async () => button('上下文').click())
    const context = field('群组上下文')
    for (const part of ['核对完毕', 'src/index.ts', 'testing', '继续检查', '/workspace', '工程师']) expect(context.textContent).toContain(part)
    expect(context.textContent).not.toContain('未完成的答复')
    await act(async () => button('对话').click())
    expect(field('协作消息输入').value).toBe('继续检查')
  })
  it('keeps the create button and visible guidance in sync even with advanced settings collapsed', async () => {
    const create = vi.fn(async () => true)
    await act(async () => root.render(<RoleRoomCreate engines={engines} busy={false} create={create} />))
    const status = () => container.querySelector('footer [role="status"]')!.textContent
    const submit = button('创建协作房间')
    await change('协作工作区目录', '/workspace'); await change('协作目标', '完成功能')
    expect(submit.disabled).toBe(false)
    await change('团队名称', '   ')
    expect(status()).toContain('团队名称'); expect(submit.disabled).toBe(true)
    await act(async () => submit.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    expect(create).not.toHaveBeenCalled()
    await change('团队名称', '开发团队'); await change('角色 1 名称', '重复'); await change('角色 2 名称', ' 重复 ')
    expect(status()).toContain('不同的名称'); expect(submit.disabled).toBe(true)
    await change('角色 2 名称', '开发'); await change('角色 1 职责', '  ')
    expect(status()).toContain('角色 1'); expect(status()).toContain('职责'); expect(submit.disabled).toBe(true)
    await change('角色 1 职责', '汇总')
    expect(status()).toContain('已选 3 位成员'); expect(submit.disabled).toBe(false)
  })
  it('creates configurable roles with independent engine choices and a chosen coordinator', async () => {
    const create = vi.fn(async () => true)
    await act(async () => root.render(<RoleRoomCreate engines={engines} busy={false} create={create} />))
    await change('协作目标', '完成订单功能并验证验收标准')
    await change('协作工作区目录', '/workspace'); await change('角色 1 名称', '我的助理'); await change('角色 3 引擎', 'codex')
    await change('协调助理', 'reviewer')
    await act(async () => button('创建协作房间').click())
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/workspace', coordinatorId: 'reviewer', roles: [expect.objectContaining({ name: '我的助理', engineId: 'claude-code' }), expect.objectContaining({ engineId: 'codex' }), expect.objectContaining({ engineId: 'codex' })] }))
  })
  it('preserves the request id and draft after a lost response; a later distinct message gets a new id', async () => {
    const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    await act(async () => root.render(<RoleRoomConversation room={room} asks={[]} busy={false} send={send} action={vi.fn()} answer={vi.fn()} />))
    await change('协作消息输入', '请一起检查'); await change('对话方式', 'direct'); await change('发送给角色', 'engineer')
    await act(async () => button('发送协作消息').click()); expect(field('协作消息输入').value).toBe('请一起检查')
    await act(async () => button('发送协作消息').click()); expect(send.mock.calls[0]![0]).toEqual(send.mock.calls[1]![0]); expect(send.mock.calls[0]![0]).toMatchObject({ mode: 'direct', targetRoleId: 'engineer' })
    await change('协作消息输入', '继续'); await act(async () => button('发送协作消息').click())
    expect(send.mock.calls[2]![0].id).not.toBe(send.mock.calls[0]![0].id)
  })
  it('switches tools through mentions, respects IME and Shift+Enter, and renders native markdown', async () => {
    const send = vi.fn(async () => true)
    const previous = { ...room, turns: [{ id: 'first', text: '你好', mode: 'direct' as const, targetRoleId: 'assistant', state: 'completed' as const, createdAt: room.createdAt, steps: [{ roleId: 'assistant', purpose: 'reply' as const, state: 'completed' as const, text: '**分析**\n\n- 检查实现\n- 验证结果' }] }] }
    await act(async () => root.render(<RoleRoomConversation room={previous} asks={[]} busy={false} send={send} action={vi.fn()} answer={vi.fn()} />))
    expect(container.querySelector('.lumo-role-reply strong')?.textContent).toBe('助理')
    expect(container.querySelectorAll('.lumo-role-reply li')).toHaveLength(2)
    await change('协作消息输入', '@工程师 继续实现')
    expect(field('发送给角色').value).toBe('engineer'); expect(field('协作消息输入').value).toBe('继续实现')
    const enter = async (options: KeyboardEventInit) => act(async () => field('协作消息输入').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...options })))
    await enter({ isComposing: true }); await enter({ shiftKey: true }); expect(send).not.toHaveBeenCalled()
    await enter({}); expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: '继续实现', targetRoleId: 'engineer', mode: 'direct' }))
  })
  it('keeps member controls secondary and saves the chosen group logo and color', async () => {
    const setAppearance = vi.fn(async () => true)
    await act(async () => root.render(<RoleRoomConversation room={room} asks={[]} busy={false} send={vi.fn()} action={vi.fn()} answer={vi.fn()} setAppearance={setAppearance} />))
    expect(container.querySelector('aside[aria-label="群组设置"]')).toBeNull()
    await act(async () => button('群组设置').click())
    await change('群组 Logo', 'bolt'); await change('群组颜色', '#ab1234')
    await act(async () => button('保存群组外观').click())
    expect(setAppearance).toHaveBeenCalledWith({ logo: 'bolt', color: '#ab1234' })
  })
  it('reorders speakers, switches the lead and shows model notices from the member panel', async () => {
    const reorder = vi.fn(async () => true)
    const noticed = { ...room, turns: [{ id: 't', text: '开始', mode: 'relay' as const, state: 'completed' as const, createdAt: room.createdAt, notices: ['「工程师」已保存的模型 gone 不在工具当前提供的列表中，本轮沿用工具当前模型（small）。'], steps: [] }] }
    await act(async () => root.render(<RoleRoomConversation room={noticed} asks={[]} busy={false} send={vi.fn()} action={vi.fn()} answer={vi.fn()} reorder={reorder} engines={engines} />))
    expect(container.querySelector('[role="log"]')!.textContent).toContain('本轮沿用工具当前模型')
    await act(async () => button('群组成员').click())
    expect(button('助理 上移').disabled).toBe(true); expect(button('工程师 下移').disabled).toBe(true)
    await act(async () => button('助理 下移').click())
    expect(reorder).toHaveBeenLastCalledWith({ order: ['engineer', 'assistant'], coordinatorId: 'assistant' })
    await act(async () => button('设为主导').click())
    expect(reorder).toHaveBeenLastCalledWith({ order: ['assistant', 'engineer'], coordinatorId: 'engineer' })
  })
  it('attributes actual replies and approvals to their role, and exposes cancellation while executing', async () => {
    const action = vi.fn(async () => true), answer = vi.fn(async () => true)
    const active = { ...room, busy: true, turns: [{ id: 't', text: '修复', mode: 'direct' as const, state: 'running' as const, createdAt: room.createdAt, targetRoleId: 'engineer', steps: [{ roleId: 'engineer', purpose: 'reply' as const, state: 'running' as const, text: '定位到缺陷' }] }] }
    await act(async () => root.render(<RoleRoomConversation room={active} asks={[{ id: 'ask', title: '编辑文件', status: 'pending', source: { session_ref: 's2' }, options: [{ id: 'allow', label: '允许一次' }] }]} busy={false} send={vi.fn()} action={action} answer={answer} />))
    expect(container.querySelector('[role="log"]')!.textContent).toContain('工程师codex')
    expect(container.querySelector('[aria-label="发送协作消息"]')).toBeNull(); expect(answer).not.toHaveBeenCalled()
    await act(async () => button('允许一次').click()); expect(answer).toHaveBeenCalledWith('ask', 'allow')
    await act(async () => button('停止协作').click()); expect(action).toHaveBeenCalledWith('stop')
  })
  it('loads persisted rooms without creating sessions or resending prompts', async () => {
    const request = vi.fn(async (url: string) => response(url.endsWith('/engines') ? { engines } : url.endsWith('/sessions') ? { sessions: [], identity: room } : url.split('?')[0]!.endsWith('/rooms') ? { rooms: [room], identity: room } : url.includes('/asks') ? { asks: [] } : { room, identity: room }))
    vi.stubGlobal('fetch', request)
    await act(async () => root.render(<RoleRoomSurface onClose={vi.fn()} />))
    expect(container.textContent).toContain('个人团队'); expect(container.querySelector('[data-engine-logo="claude-code"]')).not.toBeNull()
    expect(request.mock.calls.every(([url]) => !/\/(attach|resume|prompt)$/u.test(url))).toBe(true)
  })
  it('applies persisted appearance to both the history and conversation after saving and refreshing', async () => {
    let saved = structuredClone(room)
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/appearance')) { saved = { ...saved, appearance: JSON.parse(init!.body as string) }; return response({ room: saved, identity: saved }) }
      return response(url.endsWith('/engines') ? { engines } : url.endsWith('/sessions') ? { sessions: [], identity: room } : url.split('?')[0]!.endsWith('/rooms') ? { rooms: [saved], identity: saved } : url.includes('/asks') ? { asks: [] } : { room: saved, identity: saved })
    })
    vi.stubGlobal('fetch', request)
    await act(async () => root.render(<RoleRoomSurface onClose={vi.fn()} />))
    await act(async () => button('群组设置').click()); await change('群组 Logo', 'bolt')
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="橙色"]')!.click())
    await act(async () => button('保存群组外观').click())
    expect(saved.appearance).toEqual({ logo: 'bolt', color: '#dd7b28' })
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(container.querySelector('.lumo-chat-header [data-room-logo]')?.getAttribute('data-room-logo')).toBe('bolt')
    expect(container.querySelector('.lumo-chat-history [data-room-logo]')?.getAttribute('data-room-logo')).toBe('bolt')
    expect(container.textContent).toContain('群组外观已保存')
  })
  it('clears the room and pending drafts when the trusted account changes on focus', async () => {
    let changed = false
    vi.stubGlobal('fetch', vi.fn(async (url: string) => response(url.endsWith('/engines') ? { engines } : url.endsWith('/sessions') ? { sessions: [], identity: room } : url.split('?')[0]!.endsWith('/rooms') ? { rooms: changed ? [] : [room], identity: { ...room, userId: changed ? 'other' : room.userId } } : url.includes('/asks') ? { asks: [] } : { room, identity: room })))
    await act(async () => root.render(<RoleRoomSurface onClose={vi.fn()} />))
    await change('协作消息输入', 'private draft')
    changed = true; await act(async () => window.dispatchEvent(new Event('focus')))
    expect(container.textContent).not.toContain('个人团队'); expect(container.querySelector('[aria-label="协作消息输入"]')).toBeNull()
  })
  it('shows each member reply with its model, real tool calls, timing and the delegation overview', async () => {
    const steps = [
      { roleId: 'engineer', purpose: 'reply' as const, state: 'completed' as const, text: '导出已改成后台任务。', startedAt: '2026-12-04T07:33:00.000Z', endedAt: '2026-12-04T07:35:12.000Z',
        tools: [{ id: 't1', title: '编辑 src/export/orders.ts', kind: 'edit', status: 'completed', path: '/workspace/src/export/orders.ts', added: 38, removed: 21, startedAt: '2026-12-04T07:33:00.000Z', endedAt: '2026-12-04T07:33:02.000Z' },
          { id: 't2', title: '运行 pnpm test export', kind: 'execute', status: 'completed', result: '24 passed', startedAt: '2026-12-04T07:33:02.000Z', endedAt: '2026-12-04T07:33:31.800Z' }] },
      { roleId: 'assistant', purpose: 'summary' as const, state: 'completed' as const, text: '汇总：可以合并。', startedAt: '2026-12-04T07:35:12.000Z', endedAt: '2026-12-04T07:35:20.000Z' },
    ]
    const withTurn = { ...room, sessionModels: { engineer: { source: 'config' as const, configId: 'model', currentModelId: 'claude-sonnet-4-6', availableModels: [] } },
      turns: [{ id: 'turn', text: '订单导出改成异步任务', mode: 'relay' as const, state: 'completed' as const, createdAt: '2026-12-04T07:33:00.000Z', steps }] }
    await act(async () => root.render(<RoleRoomConversation room={withTurn} asks={[]} busy={false} send={vi.fn()} action={vi.fn()} answer={vi.fn()} />))
    const reply = container.querySelector('.lumo-role-reply')!
    expect(reply.textContent).toContain('工程师'); expect(reply.textContent).toContain('claude-sonnet-4-6')
    expect(reply.querySelectorAll('.lumo-room-tool')).toHaveLength(2)
    expect(reply.textContent).toContain('src/export/orders.ts'); expect(reply.textContent).toContain('+38'); expect(reply.textContent).toContain('-21'); expect(reply.textContent).toContain('24 passed')
    expect(reply.querySelector('.lumo-role-reply-meta')!.textContent).toMatch(/完成 · 2 分 12 秒$/u)
    expect(container.querySelectorAll('.lumo-room-delegation-card')).toHaveLength(2)
    expect(container.querySelector('.lumo-room-delegation')!.textContent).toContain('委派智能体')
  })
  it('exposes the role room entry only in local deployment', () => {
    expect(availableSurfaces(true)).toContain('agents'); expect(availableSurfaces(false)).not.toContain('agents')
    history.replaceState({}, '', '/?lumo=agents'); expect(querySurface()).toBe('agents')
  })
  it.each([true, false])('keeps creative surfaces reachable by slash commands but out of both sidebar menus (local=%s)', local => {
    expect(navigationSurfaces(local)).not.toContain('design'); expect(navigationSurfaces(local)).not.toContain('presentation')
    expect(availableSurfaces(local)).toContain('design'); expect(availableSurfaces(local)).toContain('presentation')
    history.replaceState({}, '', '/?lumo=design'); expect(querySurface()).toBe('design')
    history.replaceState({}, '', '/?lumo=presentation'); expect(querySurface()).toBe('presentation')
  })
})
