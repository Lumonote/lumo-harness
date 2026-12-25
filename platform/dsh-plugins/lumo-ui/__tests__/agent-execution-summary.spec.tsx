// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentExecutionSummary, sessionReadings, useSessionFilters } from '../src/client/agent-execution-summary.tsx'
import type { HistoryEvent, SessionView, TranscriptItem } from '../src/client/acp-session-state.ts'

const session: SessionView = { realm: 'local', userId: 'u', id: 's1', engineId: 'codex', modelId: 'test-model', state: 'idle', cwd: '/work' }
const events: HistoryEvent[] = [
  { seq: 1, event: { sessionId: 's1', type: 'turn.started', at: '2026-12-22T10:00:00Z' } },
  { seq: 2, event: { sessionId: 's1', type: 'session.usage', usage: { used: 240, size: 2048 } } },
  { seq: 3, event: { sessionId: 's1', type: 'session.usage', usage: { used: 512, size: 2048 } } },
  { seq: 4, event: { sessionId: 's1', type: 'turn.ended', at: '2026-12-22T10:00:15Z' } },
]
let container: HTMLDivElement, root: Root
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); container = document.createElement('div'); root = createRoot(container) })
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals() })

describe('execution summaries use measured, session-scoped facts', () => {
  it('uses the latest valid usage snapshot and ignores events for another session', () => {
    const history = [...events,
      { seq: 5, event: { sessionId: 's1', type: 'session.usage', usage: { used: -1, size: 0 } } },
      { seq: 6, event: { sessionId: 'other', type: 'session.usage', usage: { used: 5000, size: 8192 } } },
    ]
    expect(sessionReadings(history, 's1')).toMatchObject({ turns: 1, usage: { used: 512, size: 2048 } })
    expect(sessionReadings(history, 'unknown').usage).toBeUndefined()
  })

  it('shows measured time, actual calls and latest file owner without duplicating command bodies', async () => {
    const locate = vi.fn()
    const history = events.slice()
    const items: TranscriptItem[] = [
      { kind: 'tool', title: 'shell secret', status: 'completed', toolCallId: 'c1', input: 'sensitive', diffs: [{ path: 'file.ts', newText: 'secret' }] },
      { kind: 'tool', title: 'edit', status: 'failed', toolCallId: 'c2', diffs: [{ path: 'file.ts', newText: 'secret' }] },
      { kind: 'plan', entries: [{ content: 'plan', status: 'in_progress' }] },
    ]
    const render = () => act(async () => root.render(<AgentExecutionSummary session={session} events={history} items={items} running={false} partial locate={locate} />))
    await render()
    expect(container.textContent).toContain('工具调用 2 次 · 失败 1 次')
    expect(container.textContent).toContain('15.0 s')
    expect(container.textContent).toContain('仅统计已加载的记录')
    expect(container.textContent).toContain('512 / 2,048 tokens')
    expect(container.textContent).not.toMatch(/secret|sensitive/u)
    expect(container.querySelectorAll('details button')).toHaveLength(1)
    await act(async () => container.querySelector<HTMLButtonElement>('details button')!.click())
    expect(locate).toHaveBeenCalledWith(1)
    await act(async () => container.querySelector<HTMLButtonElement>('section > button')!.click())
    expect(locate).toHaveBeenCalledWith(2)
    history.push({ seq: 5, event: { sessionId: 's1', type: 'session.usage', usage: { used: 900, size: 2048 } } })
    await render()
    expect(container.textContent).toContain('900 / 2,048 tokens')
  })

  it('combines model, status and workspace before paginating session history', async () => {
    const sessions = Array.from({ length: 70 }, (_, i) => ({ ...session, id: 's' + i, modelId: i > 50 ? 'model-b' : 'model-a',
      state: i >= 65 ? 'running' : 'idle', cwd: i === 69 ? '/last' : '/work' }))
    function Panel() {
      const page = useSessionFilters(sessions, 'identity')
      return <>{page.controls}<output>{page.entries.map(row => row.id).join(',')}</output></>
    }
    const select = (label: string, value: string) => act(async () => {
      const el = container.querySelector<HTMLSelectElement>('[aria-label="' + label + '"]')!
      el.value = value
      el.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => root.render(<Panel />))
    expect(container.querySelector('output')?.textContent).not.toContain('s69')
    await select('按会话模型筛选', 'model-b')
    await select('按会话状态筛选', 'running')
    await select('按会话工作区筛选', '/last')
    expect(container.querySelector('output')?.textContent).toBe('s69')
    await select('按会话模型筛选', 'model-a')
    expect(container.textContent).toContain('没有匹配的会话')
    await act(async () => container.querySelector<HTMLButtonElement>('.lumo-session-filters button')!.click())
    expect(container.querySelector('output')?.textContent).toContain('s0,')
  })
})
