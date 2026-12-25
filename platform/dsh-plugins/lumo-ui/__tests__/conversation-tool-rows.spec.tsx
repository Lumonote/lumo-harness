// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentToolGroup, AgentToolResult, type ToolItem } from '../src/client/agent-execution-content.tsx'
import { AgentChatActivity, type ChatActivity } from '../src/client/agent-chat-activity.tsx'

const tool = (over: Partial<ToolItem> & { toolCallId: string; title: string }): ToolItem => ({ kind: 'tool', status: 'completed', ...over })
const items: ToolItem[] = [
  tool({ toolCallId: 't1', title: "执行: /bin/zsh -lc 'rg --files -g AGENTS.md -g package.json -g README*'", toolKind: 'execute', startedAt: '2026-12-05T04:00:00.000Z', endedAt: '2026-12-05T04:00:01.200Z' }),
  tool({ toolCallId: 't2', title: '编辑 src/export/orders.ts', toolKind: 'edit', diffs: [{ path: '/w/src/export/orders.ts', oldText: 'a\nb\nc', newText: 'a\nb\nc\nd\ne' }] }),
  tool({ toolCallId: 't3', title: "执行: /bin/zsh -lc 'git status --short --branch'", toolKind: 'execute', status: 'failed', exitCode: 1 }),
  tool({ toolCallId: 't4', title: "执行: /bin/zsh -lc 'pnpm test'", toolKind: 'execute', output: 'Tests  24 passed' }),
]
let container: HTMLDivElement, root: Root
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); container = document.createElement('div'); document.body.append(container); root = createRoot(container) })
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

describe('conversation tool rows', () => {
  it('shows one compact row per call instead of the whole shell invocation', async () => {
    await act(async () => root.render(<AgentToolGroup items={items} indices={[0, 1, 2, 3]} />))
    const rows = [...container.querySelectorAll('.lumo-tool-row')]
    expect(rows).toHaveLength(4)
    expect(rows[0]!.textContent).toContain('运行'); expect(rows[0]!.textContent).toContain('rg --files')
    expect(rows[0]!.textContent).not.toContain('/bin/zsh'); expect(rows[0]!.textContent).not.toContain('-lc')
    expect(rows[1]!.textContent).toContain('编辑'); expect(rows[1]!.textContent).toContain('+2')
    expect(rows[2]!.textContent).toContain('退出码 1')
    expect(rows[3]!.textContent).toContain('24 passed')
    expect(rows[0]!.querySelector('.lumo-tool-meta')!.textContent).toBe('1.2 s')
    // 原文没有被丢掉：悬停提示与展开详情里仍然完整。
    expect(rows[0]!.querySelector('.lumo-tool-summary')!.getAttribute('title')).toContain('/bin/zsh -lc')
  })

  it('reports real counts in the group header and keeps every row addressable for jump-to-conversation', async () => {
    await act(async () => root.render(<AgentToolGroup items={items} indices={[5, 6, 7, 8]} />))
    const head = container.querySelector('.lumo-tool-group-head')!
    expect(head.textContent).toContain('工具调用 4 项'); expect(head.textContent).toContain('3 项完成'); expect(head.textContent).toContain('1 项失败')
    expect([...container.querySelectorAll('[data-activity-index]')].map(el => el.getAttribute('data-activity-index'))).toEqual(['5', '6', '7', '8'])
    await act(async () => head.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(container.querySelectorAll('.lumo-tool-row')).toHaveLength(0)
  })

  it('expands a single call to the untouched input, output and diff', async () => {
    await act(async () => root.render(<AgentToolResult item={tool({ toolCallId: 't', title: '编辑 a.ts', input: 'write file', output: 'done', diffs: [{ path: 'a.ts', oldText: 'old', newText: 'new' }] })} />))
    expect(container.textContent).not.toContain('write file')
    await act(async () => container.querySelector<HTMLButtonElement>('.lumo-tool-summary')!.click())
    expect(container.textContent).toContain('write file'); expect(container.textContent).toContain('done'); expect(container.textContent).toContain('a.ts')
  })
})

describe('execution record sidebar', () => {
  const entries: ChatActivity[] = [
    { id: '1', title: "执行: /bin/zsh -lc 'rg --files -g AGENTS.md'", action: '运行', target: 'rg --files -g AGENTS.md', detail: '', state: 'completed', jump: vi.fn() },
    { id: '2', title: "执行: /bin/zsh -lc 'git status'", action: '运行', target: 'git status', detail: '', state: 'failed', jump: vi.fn() },
    { id: '3', title: "执行: /bin/zsh -lc 'pnpm test'", action: '运行', target: 'pnpm test', detail: '', state: 'in_progress', jump: vi.fn() },
  ]
  it('summarises real counts, drops the repeated tool label and filters by state', async () => {
    await act(async () => root.render(<AgentChatActivity running pending={0} onPermissions={vi.fn()} entries={entries} />))
    const filters = [...container.querySelectorAll('.lumo-activity-filters button')]
    expect(filters.map(button => button.textContent)).toEqual(['全部 3', '进行中 1', '失败 1'])
    expect(container.querySelectorAll('.lumo-dock-timeline li')).toHaveLength(3)
    expect(container.textContent).not.toContain('工具调用')
    expect(container.textContent).not.toContain('/bin/zsh')
    await act(async () => filters[2]!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(container.querySelectorAll('.lumo-dock-timeline li')).toHaveLength(1)
    expect(container.querySelector('.lumo-dock-timeline li')!.textContent).toContain('git status')
  })

  it('still jumps to the conversation from a filtered row', async () => {
    await act(async () => root.render(<AgentChatActivity running={false} pending={0} onPermissions={vi.fn()} entries={entries} />))
    await act(async () => container.querySelector<HTMLButtonElement>('.lumo-dock-timeline button')!.click())
    expect(entries[0]!.jump).toHaveBeenCalledOnce()
  })
})
