// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import { AgentChatHistory } from '../src/client/agent-chat-history.tsx'
import { useAcpSession } from '../src/client/use-acp-session.ts'
import { useTranscriptWindow } from '../src/client/acp-transcript-window.tsx'
import { AgentToolGroup } from '../src/client/agent-execution-content.tsx'
import { mergeHistory, reduceTranscript, replayTranscript, type TranscriptItem } from '../src/client/acp-session-state.ts'
import { DiffReviewPanel } from '../src/client/diff-review-panel.tsx'
import { AgentContextBrowser } from '../src/client/agent-context-browser.tsx'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })
const entry = { version: 1, session_id: 'session', agent_id: 'agent', model_id: 'model', provider_id: 'provider',
  call_id: 'call', tool: 'write', file: 'code.ts', before: '', after: 'one', source: 'file-snapshot', seq: 1, time: 1 }

it('does not calculate or mount collapsed diffs, keeps draft state and renders only the active rows', async () => {
  const after = Array.from({ length: 10000 }, (_, n) => 'line ' + (n + 1)).join('\n')
  const request = vi.fn().mockResolvedValue({ session_ref: 'session', comments_enabled: true, entries: [
    { ...entry, after, version_digest: 'a'.repeat(64) },
    { ...entry, file: 'second.ts', seq: 2, after },
  ] })
  const { container } = render(<DiffReviewPanel request={request} initialSession="session" />)
  await act(async () => {})
  const label = screen.getByText('code.ts', { selector: 'summary b' })
  const details = label.closest('details')!
  const toggle = (open: boolean) => {
    details.open = open
    fireEvent(details, new Event('toggle'))
  }
  expect(container.querySelectorAll('table')).toHaveLength(0)
  toggle(true)
  const table = container.querySelector('table')!
  expect(table.querySelectorAll('tr.lumo-diff-added')).toHaveLength(120)
  expect(table.textContent).toContain('+line 120')
  fireEvent.click(screen.getByLabelText('code.ts 变更行下一页'))
  const next = container.querySelector('table')!
  expect(next.textContent).toContain('@@ -0,0 +1,10000 @@')
  expect(next.querySelector('tr.lumo-diff-added code')?.textContent).toBe('+line 121')
  expect(next.querySelector<HTMLTableRowElement>('tr.lumo-diff-added')?.title).toBe('Agent agent · model · session')
  fireEvent.change(screen.getByLabelText('code.ts 评论'), { target: { value: 'pending' } })
  toggle(false)
  expect(container.querySelectorAll('table')).toHaveLength(0)
  toggle(true)
  expect(container.querySelectorAll('table')).toHaveLength(1)
  expect((screen.getByLabelText('code.ts 评论') as HTMLTextAreaElement).value).toBe('pending')
})

it('aborts prior reads when switching review sessions and ignores stale data even if the transport ignores abort', async () => {
  let finish!: (data: unknown) => void
  const request = vi.fn().mockImplementation(() => new Promise(resolve => { finish = resolve }))
  render(<DiffReviewPanel request={request} initialSession="session" />)
  fireEvent.change(screen.getByLabelText('变更审阅会话 ID'), { target: { value: 'other' } })
  expect(request.mock.calls[0]![1].signal.aborted).toBe(true)
  await act(async () => finish({ session_ref: 'session', entries: [entry] }))
  expect(screen.queryByRole('table')).toBeNull()
})

it('merges overlapping live history once and projects mixed events identically to immutable streaming', () => {
  const events = [
    { type: 'message.chunk', role: 'user', text: 'test' },
    { type: 'message.chunk', role: 'agent', text: 're' },
    { type: 'message.chunk', role: 'agent', text: 'play' },
    { type: 'plan.updated', entries: [{ content: 'first', status: 'pending' }] },
    ...Array.from({ length: 1000 }, (_, i) => ({ type: 'tool.call', toolCallId: String(i), input: 'read' })),
    { type: 'plan.updated', entries: [{ content: 'second', status: 'completed' }] },
    ...Array.from({ length: 1000 }, (_, i) => ({ type: 'tool.update', toolCallId: String(i), output: 'ok', status: 'completed' })),
    { type: 'turn.ended', stopReason: 'cancelled' },
  ].map((event, seq) => ({ event: Object.freeze(event), seq }))
  const merged = mergeHistory([...events.slice(0, 500), { seq: 500, event: { type: 'session.closed' } }], events.slice(500).reverse())
  expect(merged).toEqual(events)
  const snapshot = replayTranscript(merged)
  expect(snapshot).toEqual(events.reduce((items, row) => reduceTranscript(items, row.event), [] as TranscriptItem[]))
  const changed = reduceTranscript(snapshot, { type: 'tool.update', toolCallId: '0', output: 'changed' })
  expect(snapshot[2]).toMatchObject({ output: 'ok' })
  expect(changed[2]).toMatchObject({ output: 'changed' })
})

function Transcript({ items, scope = 'session' }: { items: TranscriptItem[]; scope?: string }) {
  const { scroll, controls, locate, blocks, focus } = useTranscriptWindow(items, scope)
  return <><button onClick={() => locate(510)}>jump</button>{controls}<div role="log" {...scroll}>
    {blocks.map(block => block.kind === 'tools'
      ? <AgentToolGroup key={block.indices[0]} items={block.items} indices={block.indices} focus={focus} />
      : <div key={block.index} data-activity-index={block.index} tabIndex={-1}>{block.index}</div>)}
  </div></>
}

it('bounds 1,500 messages and 1,000 tools, jumps across both windows and stays on the chosen page while streaming', () => {
  const messages: TranscriptItem[] = Array.from({ length: 1500 }, (_, n) => ({ kind: 'text', role: 'user', text: String(n) }))
  const tools: TranscriptItem[] = Array.from({ length: 1000 }, (_, n) => ({ kind: 'tool', title: 'Read', input: 'input ' + n, status: 'completed', toolCallId: String(n) }))
  const items = [...messages.slice(0, 10), ...tools, ...messages.slice(10)]
  const { container, rerender } = render(<Transcript items={items} />)
  expect(container.querySelectorAll('[data-activity-index]')).toHaveLength(48)
  expect(screen.getByText('2499')).toBeTruthy()
  fireEvent.click(screen.getByText('更早消息'))
  expect(screen.getByText('2451')).toBeTruthy()
  rerender(<Transcript items={[...items, messages[0]!]} />)
  expect(screen.getByText('2451')).toBeTruthy()
  expect(screen.queryByText('2500')).toBeNull()
  fireEvent.click(screen.getByText('jump'))
  expect(container.querySelectorAll('.lumo-tool-row')).toHaveLength(48)
  expect(document.activeElement?.getAttribute('data-activity-index')).toBe('510')
  expect(screen.getByText('input 500')).toBeTruthy()
  fireEvent.click(screen.getByText('回到最新'))
  expect(screen.getByText('2500')).toBeTruthy()
  fireEvent.click(screen.getByText('更早消息'))
  rerender(<Transcript items={items} scope="new" />)
  expect(screen.getByText('2499')).toBeTruthy()
})

it.each([130, 1000, 10000])('scrolls, searches and restores the selected conversation among %d sessions without paging', count => {
  const blocks = new Map<Element, (visible: boolean) => void>()
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private notify: (entries: {isIntersecting: boolean}[]) => void) {}
    observe(element: Element) { blocks.set(element, visible => this.notify([{isIntersecting: visible}])) }
    disconnect() {}
  })
  const title = (index: number) => '对话 ' + String(index).padStart(5, '0')
  const sessions = Array.from({ length: count }, (_, i) => ({
    id: String(i), realm: 'local', userId: 'owner', state: 'idle', engineId: 'codex',
    cwd: i < count / 2 ? '/first' : '/second', title: title(i),
  }))
  const open = vi.fn(), last = count - 1
  const view = (selected: number, query = '', entries = sessions) => <AgentChatHistory rooms={[]} sessions={entries}
    selected={'session:' + selected} query={query} disabled={false} openRoom={vi.fn()} openSession={open} />
  const { rerender } = render(view(0))
  const project = within(screen.getByLabelText('项目'))
  const active = () => project.getByRole('button', { current: 'page' })
  expect(project.queryByLabelText('项目对话翻页')).toBeNull()
  if (count === 130) {
    expect(blocks.size).toBe(0)
    expect(project.getAllByLabelText(/^打开对话 /)).toHaveLength(count)
  } else {
    expect(project.getAllByLabelText(/^打开对话 /).length).toBeLessThanOrEqual(48)
    expect(project.queryByLabelText('打开对话 ' + title(last))).toBeNull()
    const showLast = Array.from(blocks.values()).at(-1)!
    act(() => showLast(true))
    expect(project.getByLabelText('打开对话 ' + title(last))).toBeTruthy()
    act(() => showLast(false))
    expect(project.queryByLabelText('打开对话 ' + title(last))).toBeNull()
    const next = Array.from(blocks.keys()).find(block => block.getAttribute('tabindex') === '0') as HTMLElement
    act(() => next.focus())
    expect(document.activeElement).toBe(next.querySelector('button'))
  }
  rerender(view(0, title(last)))
  fireEvent.click(project.getByLabelText('打开对话 ' + title(last)))
  expect(open).toHaveBeenCalledWith(String(last))
  rerender(view(last))
  expect(active().textContent).toContain(title(last))
  rerender(view(last, '', []))
  rerender(view(last))
  expect(active().textContent).toContain(title(last))
  fireEvent.click(within(screen.getByLabelText('最近对话记录')).getByLabelText('打开对话 ' + title(0)))
  expect(open.mock.calls).toEqual([[String(last)], ['0']])
  rerender(view(0))
  expect(active().textContent).toContain(title(0))
})

it('limits file list size, debounces rapid query changes and cancels stale previews on navigation', async () => {
  const files = Array.from({ length: 10000 }, (_, n) => ({ name: String(n), path: 'src/' + n, directory: false }))
  const request = vi.fn(async (url: string, _init?: RequestInit) => url.includes('/preview?')
    ? new Promise<Response>(() => {}) : { ok: true, json: async () => ({ files }) })
  vi.stubGlobal('fetch', request)
  const { container } = render(<AgentContextBrowser kind="files" scopePath="/session" cwd="/work" value={{}} onChange={vi.fn()} disabled={false} />)
  await act(async () => {})
  expect(screen.getByLabelText('预览文件 src/0')).toBeTruthy()
  expect(container.querySelectorAll('.lumo-context-file-row')).toHaveLength(40)
  fireEvent.click(screen.getByLabelText('项目文件下一页'))
  fireEvent.click(screen.getByLabelText('预览文件 src/40'))
  vi.useFakeTimers()
  const search = screen.getByLabelText('筛选项目文件')
  for (const value of ['t', 'ts', 'tsx']) fireEvent.change(search, { target: { value } })
  expect(request.mock.calls[1]![1]?.signal?.aborted).toBe(true)
  expect(request).toHaveBeenCalledTimes(2)
  await act(async () => { await vi.advanceTimersByTimeAsync(161) })
  expect(request).toHaveBeenCalledTimes(3)
  expect(request.mock.calls[2]![0]).toBe('/session/files?query=tsx')
})

it('isolates four concurrent event streams and releases pending history reads on disconnect', async () => {
  const identity = { realm: 'test', userId: 'owner' }
  const sessions = Array.from({ length: 4 }, (_, n) => ({ ...identity, id: 's' + n, engineId: 'test', cwd: '/work', state: 'idle' }))
  const pending: AbortSignal[] = []
  const sources = new Map<string, Stream>()
  class Stream extends EventTarget {
    closed = false
    constructor(url: string) {
      super()
      sources.set(url.split('/').at(-2)!, this)
    }
    close() { this.closed = true }
  }
  vi.stubGlobal('EventSource', Stream)
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path.includes('/history?before=')) {
      pending.push(init.signal!)
      return new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
    }
    const body = path.endsWith('/sessions') ? { identity, sessions }
      : path.endsWith('/attach') ? { session: sessions.find(entry => path.includes('/' + entry.id + '/')) }
      : path.includes('/asks') ? { asks: [] }
      : { events: [], hasMore: true, before: 10, seq: 10 }
    return { ok: true, json: async () => body }
  })
  const hooks = sessions.map(() => renderHook(() => useAcpSession('test')))
  await act(async () => {})
  await act(async () => { await Promise.all(hooks.map(({ result }, n) => result.current.attach(sessions[n]!))) })
  expect(sources.size).toBe(4)
  act(() => {
    for (let n = 11; n <= 110; n++) for (const [sessionId, source] of sources) {
      source.dispatchEvent(new MessageEvent('session', { lastEventId: String(n), data: JSON.stringify({ type: 'message.chunk', role: 'user', text: sessionId, sessionId }) }))
    }
  })
  hooks.forEach(({ result }, n) => {
    expect(result.current.items).toHaveLength(100)
    expect(result.current.items.every(item => item.kind === 'text' && item.text === sessions[n]!.id)).toBe(true)
  })
  const reads = hooks.flatMap(({ result }) => [result.current.loadEarlier(), result.current.loadEarlier()])
  expect(pending).toHaveLength(4)
  for (const hook of hooks) hook.unmount()
  expect(pending.every(signal => signal.aborted)).toBe(true)
  expect([...sources.values()].every(source => source.closed)).toBe(true)
  expect((await Promise.all(reads)).every(ok => !ok)).toBe(true)
})
