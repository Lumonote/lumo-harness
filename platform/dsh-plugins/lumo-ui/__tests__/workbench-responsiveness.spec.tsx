// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentChatActivity, type ChatActivity } from '../src/client/agent-chat-activity.tsx'
import { AgentChatHistory } from '../src/client/agent-chat-history.tsx'
import { AgentToolGroup } from '../src/client/agent-execution-content.tsx'
import { RoomToolRows } from '../src/client/room-tool-rows.tsx'
import { handoffPreview, LocalHandoffPreview } from '../src/client/local-handoff-preview.tsx'
import { recordTiming, timingNow, workbenchTimings } from '../src/client/workbench-timing.ts'
import { visiblePoll } from '../src/client/visible-poll.ts'
import type { TranscriptItem } from '../src/client/acp-session-state.ts'

let host: HTMLDivElement, root: Root
it('skips instrumentation in desktop contexts without a performance clock', () => {
  const clock = globalThis.performance
  const before = workbenchTimings()
  try {
    vi.stubGlobal('performance', undefined)
    recordTiming('import', timingNow())
    recordTiming('activity', 0)
  } finally {
    vi.stubGlobal('performance', clock)
  }
  expect(workbenchTimings()).toEqual(before)
})
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
const click = (label: string) => act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click())
const typeSearch = (value: string) => act(async () => {
  const input = host.querySelector('input')!
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
})

describe('bounded workbench rendering', () => {
  it.each([100, 1000, 10000])('mounts a bounded window for %d events and locates the original execution', async count => {
    const jump = vi.fn()
    const entries: ChatActivity[] = Array.from({ length: count }, (_, i) => ({
      id: String(i), title: '读取 ' + i, detail: '文件 ' + i, state: i === count - 1 ? 'failed' : 'completed', jump: () => jump(i),
    }))
    const start = performance.now()
    await act(async () => root.render(<AgentChatActivity pending={0} running={false} entries={entries} onPermissions={vi.fn()} />))
    const elapsed = performance.now() - start
    const rows = host.querySelectorAll('.lumo-dock-timeline li').length
    if (process.env.LUMO_BENCH_WORKBENCH) console.info(JSON.stringify({count, rows, jsdomMountMs: Math.round(elapsed)}))
    expect(rows).toBe(48)
    expect(host.textContent).toContain('全部 ' + count)
    await click('执行记录下一页')
    expect(host.querySelector('li button')!.textContent).toContain('读取 48')
    await typeSearch('文件 ' + (count - 1))
    expect(host.querySelectorAll('li')).toHaveLength(1)
    expect(workbenchTimings().some(row => row.stage === 'search')).toBe(true)
    await act(async () => host.querySelector<HTMLButtonElement>('li button')!.click())
    expect(jump).toHaveBeenCalledWith(count - 1)
    await typeSearch('')
    await act(async () => host.querySelector<HTMLButtonElement>('.lumo-activity-filters button:last-child')!.click())
    expect(host.querySelector('li')!.dataset.state).toBe('failed')
  })
  it('preserves active history, project grouping and global search beyond the viewport', async () => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} })
    const sessions = Array.from({ length: 1000 }, (_, index) => ({
      id: String(index), realm: 'local', userId: 'owner', state: 'idle', title: 'item' + String(index).padStart(4, '0'),
      engineId: 'codex', cwd: '/p' + Math.floor(index / 200),
    }))
    const open = vi.fn()
    const view = (query: string, loading = false) => <AgentChatHistory rooms={[]} query={query} sessions={loading ? [] : sessions}
      selected="session:980" openRoom={vi.fn()} disabled={false} openSession={open} />
    await act(async () => root.render(view('', true)))
    await act(async () => root.render(view('')))
    expect(host.querySelectorAll('.lumo-history-row').length).toBeLessThanOrEqual(68)
    expect(host.querySelector('[aria-current="page"]')!.textContent).toContain('item0980')
    await act(async () => root.render(view('item0500')))
    await click('打开对话 item0500')
    expect(open).toHaveBeenCalledWith('500')
  })
  it('materializes off-page actions on a room jump and keeps the row after the jump is cleared', async () => {
    const tools = Array.from({ length: 160 }, (_, i) => ({ id: String(i), title: '读取 ' + i, status: 'completed', startedAt: '2026-12-22T00:00:00Z' }))
    const view = (jump: string) => <RoomToolRows tools={tools} cwd="/p" activityId={id => 'a' + id} jump={jump} />
    await act(async () => root.render(view('')))
    expect(host.querySelectorAll('li')).toHaveLength(48)
    await act(async () => root.render(view('a150')))
    await act(async () => root.render(view('')))
    expect(host.querySelector('[data-activity-id="a150"]')).not.toBeNull()
    await click('成员工具调用上一页')
    await act(async () => root.render(view('a150')))
    expect(host.querySelector('[data-activity-id="a150"]')).not.toBeNull()
  })
  it('resolves the original transcript index when focusing a large ACP tool group', async () => {
    const indices = Array.from({ length: 105 }, (_, i) => i + 500)
    const items = indices.map(i => ({ kind: 'tool' as const, toolCallId: String(i), status: 'completed', title: '读取 ' + i }))
    await act(async () => root.render(<AgentToolGroup items={items} indices={indices} focus={{index: 604, request: 1}} />))
    expect(document.activeElement?.getAttribute('data-activity-index')).toBe('604')
    expect(host.querySelectorAll('[data-activity-index]').length).toBeLessThanOrEqual(48)
  })
})

describe('page-local preparation and observations', () => {
  const items: TranscriptItem[] = [
    {kind: 'text', role: 'user', text: 'only the assigned directory'},
    {kind: 'text', role: 'thought', text: 'private thought'},
    {kind: 'tool', toolCallId: 'tool', title: 'private command', status: 'completed', output: 'private output'},
    {kind: 'notice', text: 'private notice'},
    {kind: 'text', role: 'agent', text: 'ready for review'},
  ]
  it('keeps first and recent text, without including tools, thoughts, attachments or notices', () => {
    const preview = handoffPreview({items: [...items, {kind: 'text', role: 'user', text: 'latest request'},
      ...Array.from({length: 500}, () => ({kind: 'text' as const, role: 'agent' as const, text: 'r'.repeat(2000)}))]})
    expect(preview).toContain('only the assigned directory')
    expect(preview).toContain('latest request')
    expect(preview).toContain('已截短')
    expect(preview.length).toBeLessThan(5000)
    expect(handoffPreview({items})).not.toContain('private')
    expect(handoffPreview({items: items.slice(1)})).toBe('')
  })
  it('never auto-fills drafts or carries a preview across a conversation or identity switch', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestIdleCallback', undefined)
    const fetch = vi.fn(), useText = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const render = (key: string, occupied: boolean) => act(async () => root.render(
      <LocalHandoffPreview key={key} items={items} disabled={false} occupied={occupied} useText={useText} />))
    await render('a', true)
    expect(host.querySelector('textarea')).toBeNull()
    await act(async () => host.querySelector('input')!.click())
    await act(async () => vi.advanceTimersByTime(50))
    expect(host.querySelector('textarea')!.value).toContain('ready for review')
    expect(host.querySelector('button')!.disabled).toBe(true)
    await render('a', false)
    expect(useText).not.toHaveBeenCalled()
    await act(async () => host.querySelector('button')!.click())
    expect(useText).toHaveBeenCalledOnce()
    await render('b', false)
    expect(host.querySelector('textarea')).toBeNull()
    expect(host.querySelector('input')!.checked).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
  })
  it('bounds sample history and displays percentiles only with sufficient observations', () => {
    vi.spyOn(performance, 'now').mockReturnValue(500)
    for (let i = 0; i < 110; i++) recordTiming('mount', 500 - i)
    expect(workbenchTimings().find(row => row.stage === 'mount')).toMatchObject({count: 100, p50: 59, p95: 104, last: 109})
  })
  it('ignores focus when hidden and stops scheduling on disposal', async () => {
    vi.useFakeTimers()
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    const read = vi.fn().mockResolvedValue(true)
    const stop = visiblePoll(read, 100, ['focus'])
    window.dispatchEvent(new Event('focus'))
    expect(read).not.toHaveBeenCalled()
    hidden.mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    expect(read).toHaveBeenCalledTimes(1)
    stop()
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(5000)
    expect(read).toHaveBeenCalledTimes(1)
  })
})
