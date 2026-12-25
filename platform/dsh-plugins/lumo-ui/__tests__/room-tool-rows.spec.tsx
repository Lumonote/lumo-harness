// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RoomToolRows, toolAction } from '../src/client/room-tool-rows.tsx'
import { RoomStepStream, roomStreamParts } from '../src/client/room-step-stream.tsx'
import { RoomDelegation } from '../src/client/room-delegation.tsx'
import type { RoomTool } from '../../acp-engines/src/room-tools.ts'
import type { RoomTurn, RoomView } from '../../acp-engines/src/role-room-model.ts'

const at = (second: number) => `2026-12-04T07:44:${String(second).padStart(2, '0')}.000Z`
const tools: RoomTool[] = [
  { id: 't1', title: '读取 src/todo.mjs', kind: 'read', status: 'completed', path: '/workspace/src/todo.mjs', startedAt: at(0), endedAt: at(1) },
  { id: 't2', title: '编辑 src/reminders.mjs', kind: 'edit', status: 'completed', path: '/workspace/src/reminders.mjs', added: 46, removed: 3, startedAt: at(1), endedAt: at(2) },
  { id: 't3', title: '运行 pnpm test', kind: 'execute', status: 'completed', result: '8 passed', startedAt: at(2), endedAt: at(4) },
  { id: 't4', title: 'bash', status: 'failed', exitCode: 1, startedAt: at(4), endedAt: at(5) },
]
const room: RoomView = { id: 'room', name: '个人团队', cwd: '/workspace', realm: 'local', userId: 'me', createdAt: at(0), coordinatorId: 'assistant', busy: false,
  sessionStates: { assistant: 'idle', reviewer: 'idle' },
  sessionModels: { reviewer: { source: 'config', configId: 'model', currentModelId: 'gpt-5.4', availableModels: [] } },
  roles: [{ id: 'assistant', name: '助理', engineId: 'claude-code', instruction: '汇总', sessionId: 's1' }, { id: 'reviewer', name: '代码审查员', engineId: 'codex', instruction: '审查', sessionId: 's2' }], turns: [] }
const turn = (steps: RoomTurn['steps']): RoomTurn => ({ id: 'turn', text: '审一下截止提醒的改动', mode: 'relay', state: 'completed', createdAt: at(0), steps })
let container: HTMLDivElement, root: Root
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); container = document.createElement('div'); document.body.append(container); root = createRoot(container) })
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

describe('group conversation tool rows', () => {
  it('renders one row per call with action, project-relative path, diff counts and real result', async () => {
    await act(async () => root.render(<RoomToolRows tools={tools} cwd="/workspace" />))
    const rows = [...container.querySelectorAll('.lumo-room-tool')]
    expect(rows).toHaveLength(4)
    expect(rows[0]!.textContent).toContain('读取'); expect(rows[0]!.textContent).toContain('src/todo.mjs'); expect(rows[0]!.textContent).not.toContain('/workspace/')
    expect(rows[1]!.textContent).toContain('+46'); expect(rows[1]!.textContent).toContain('-3')
    expect(rows[2]!.textContent).toContain('运行'); expect(rows[2]!.textContent).toContain('8 passed')
    expect(rows[3]!.textContent).toContain('退出码 1')
    expect(rows[0]!.querySelector('.lumo-room-tool-meta')!.textContent).toBe('1.0 s')
    expect(container.querySelector('[aria-label="工具调用"]')).toBeTruthy()
  })

  it('falls back to the real verb in the title when the engine sends no action kind', () => {
    const base = { id: 'x', status: 'completed', startedAt: at(0) }
    expect(toolAction({ ...base, title: '运行 pnpm test' })).toBe('运行')
    expect(toolAction({ ...base, title: 'Read src/a.ts' })).toBe('读取')
    expect(toolAction({ ...base, title: '补丁 src/a.ts' })).toBe('编辑')
    expect(toolAction({ ...base, title: '整理会议纪要' })).toBe('工具')
  })

  it('collapses long completed histories while keeping every call available on expansion', async () => {
    const completed = tools.map(tool => ({ ...tool, status: 'completed' }))
    await act(async () => root.render(<RoomToolRows tools={completed} cwd="/workspace" />))
    const group = container.querySelector('details')!
    expect(group.open).toBe(false)
    expect(group.querySelector('summary')!.textContent).toContain('已完成 4 项工具调用')
    await act(async () => group.querySelector('summary')!.click())
    expect(group.open).toBe(true)
    expect(group.querySelectorAll('.lumo-room-tool')).toHaveLength(4)
    // An update to a recorded result must not close a group the reader opened.
    await act(async () => root.render(<RoomToolRows tools={completed.map(tool => ({ ...tool, result: '已核对' }))} cwd="/workspace" />))
    expect(group.open).toBe(true)
  })

  it('keeps failures and active calls visible with exact state counts', async () => {
    await act(async () => root.render(<RoomToolRows tools={[...tools, { id: 'queued', title: '读取配置', status: 'pending', startedAt: at(6) }, { id: 'active', title: '运行检查', status: 'in_progress', startedAt: at(7) }, { id: 'stopped', title: '搜索目录', status: 'cancelled', startedAt: at(8) }]} cwd="/workspace" />))
    const group = container.querySelector('details')!
    expect(group.open).toBe(true)
    const summary = group.querySelector('summary')!.textContent
    for (const value of ['7 项工具调用', '3 已完成', '1 执行中', '1 等待中', '1 失败', '1 已停止']) expect(summary).toContain(value)
  })

  it.each(['running', 'awaiting_confirmation'])('keeps state %s in the summary and expands unknown actions', async status => {
    await act(async () => root.render(<RoomToolRows tools={[...tools.map(tool => ({ ...tool, status: 'completed' })), { id: 'unfinished', title: '运行检查', status, startedAt: at(9) }]} cwd="/workspace" />))
    const group = container.querySelector('details')!
    expect(group.open).toBe(status !== 'running')
    expect(group.querySelector('summary')!.textContent).toContain(status === 'running' ? '1 执行中' : '1 状态待确认')
  })
})

describe('delegation overview for relay and discussion turns', () => {
  it('shows who was delegated what, with model, state, first finding, tool count, duration and detail entry', async () => {
    const inspect = vi.fn()
    const steps: RoomTurn['steps'] = [
      { roleId: 'reviewer', purpose: 'reply', state: 'completed', text: '# 结论\n单一下截止提醒的改动，重点看重复提醒和时区。', tools: [tools[1]!], startedAt: at(0), endedAt: at(11) },
      { roleId: 'assistant', purpose: 'summary', state: 'running', text: '' },
    ]
    await act(async () => root.render(<RoomDelegation room={room} turn={turn(steps)} inspect={inspect} />))
    const cards = [...container.querySelectorAll('.lumo-room-delegation-card')]
    expect(container.textContent).toContain('委派智能体'); expect(container.textContent).toContain('主会话')
    expect(cards).toHaveLength(2)
    expect(cards[0]!.textContent).toContain('代码审查员'); expect(cards[0]!.textContent).toContain('gpt-5.4'); expect(cards[0]!.textContent).toContain('✓ 已完成')
    expect(cards[0]!.textContent).toContain('单一下截止提醒的改动，重点看重复提醒和时区。'); expect(cards[0]!.textContent).not.toContain('结论')
    expect(cards[0]!.textContent).toContain('工具调用 1 次'); expect(cards[0]!.textContent).toContain('11.0 s')
    expect(cards[1]!.textContent).toContain('助理 · 汇总'); expect(cards[1]!.textContent).toContain('执行中')
    await act(async () => [...container.querySelectorAll('button')].find(button => button.textContent === '详情')!.click())
    expect(inspect).toHaveBeenCalledExactlyOnceWith('s2')
  })

  it('stays out of the way for a single-member reply', async () => {
    const steps: RoomTurn['steps'] = [{ roleId: 'reviewer', purpose: 'reply', state: 'completed', text: '完成' }]
    await act(async () => root.render(<RoomDelegation room={room} turn={turn(steps)} />))
    expect(container.querySelector('.lumo-room-delegation')).toBeNull()
  })

  it('summarizes completed delegation without duplicating expanded member cards by default', async () => {
    const steps: RoomTurn['steps'] = [{ roleId: 'reviewer', purpose: 'reply', state: 'completed', text: '已核对' }, { roleId: 'assistant', purpose: 'summary', state: 'completed', text: '已汇总' }]
    await act(async () => root.render(<RoomDelegation room={room} turn={turn(steps)} />))
    const group = container.querySelector('details')!
    expect(group.open).toBe(false)
    expect(group.querySelector('summary')!.textContent).toContain('2 位成员 · 2/2 已完成')
    await act(async () => group.querySelector('summary')!.click())
    expect(group.open).toBe(true)
    expect(group.querySelectorAll('.lumo-room-delegation-card')).toHaveLength(2)
    await act(async () => root.render(<RoomDelegation room={room} turn={{ ...turn(steps), state: 'running', steps: [steps[0]!, { ...steps[1]!, state: 'running' }] }} />))
    expect(group.open).toBe(true)
    expect(group.querySelector('summary')!.textContent).toContain('1/2 已完成 · 执行中')
  })
})

describe('群组回复与工具时间线', () => {
  it('groups adjacent operations between the actual text blocks and preserves expansion', async () => {
    const text = '先检查。再测试。已通过。'
    const step = { roleId: 'r', purpose: 'reply' as const, state: 'completed' as const, text,
      tools: tools.slice(0, 3).map((tool, i) => ({ ...tool, textOffset: i === 2 ? 8 : 4 })) }
    await act(async () => root.render(<RoomStepStream step={step} jump="" cwd="/workspace" activityId={id => id} />))
    expect([...container.children].map(node => node.tagName === 'DETAILS' ? '工具' : node.textContent)).toEqual(['先检查。', '工具', '再测试。', '工具', '已通过。'])
    const details = container.querySelectorAll('details')
    expect(details[0]!.open).toBe(false)
    expect(details[0]!.querySelectorAll('li')).toHaveLength(2)
    await act(async () => details[0]!.querySelector('summary')!.click())
    expect(details[0]!.open).toBe(true)
    expect(details[1]!.open).toBe(false)
  })

  it('keeps old tool lists intact and never splits a fenced code block', () => {
    expect(roomStreamParts('历史回复', tools)).toEqual([{ offset: 0, tools }])
    const code = '~~~ts\nconst a = 1\n~~~'
    expect(roomStreamParts(code, [{ ...tools[0]!, textOffset: 9 }])[0]?.offset).toBe(0)
  })
})
