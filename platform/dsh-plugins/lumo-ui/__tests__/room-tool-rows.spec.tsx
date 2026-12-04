// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RoomToolRows, toolAction } from '../src/client/room-tool-rows.tsx'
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
})
