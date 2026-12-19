// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RunTreePanel } from '../src/client/run-tree-panel.tsx'

class Source {
  static instances: Source[] = []
  onerror?: () => void
  closed = false
  handlers = new Map<string, (event: { data: string }) => void>()
  constructor(readonly url: string) { Source.instances.push(this) }
  addEventListener(type: string, listener: (event: { data: string }) => void) { this.handlers.set(type, listener) }
  close() { this.closed = true }
  emit(type: string, data: unknown) { this.handlers.get(type)?.({ data: JSON.stringify(data) }) }
}
afterEach(() => { vi.unstubAllGlobals(); Source.instances = [] })
describe('RunTreePanel stream wiring', () => {
  it('holds all connections while the shell is offline and resumes one read-only stream without replaying writes', async () => {
    vi.stubGlobal('EventSource', Source)
    vi.stubGlobal('__LUMO_RUNTIME_STATUS__', 'offline')
    const request = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ seq: 1, nodes: [] })))
    vi.stubGlobal('fetch', request)
    const container = document.createElement('div')
    const root = createRoot(container)
    const runtime = (status: string) => act(async () => { window.dispatchEvent(new CustomEvent('lumo:runtime-status', { detail: { status } })) })
    try {
      await act(async () => root.render(<RunTreePanel tasks={[{ id: 't', title: 'T', state: 'RUNNING', assignee_user_id: 'u', created_at: '', updated_at: '' }]} />))
      expect(request).not.toHaveBeenCalled()
      expect(Source.instances).toHaveLength(0)
      expect(container.textContent).toContain('已暂停更新')
      await runtime('ready')
      await runtime('ready')
      expect(Source.instances).toHaveLength(1)
      await runtime('offline')
      expect(Source.instances[0]?.closed).toBe(true)
      await runtime('ready')
      expect(Source.instances).toHaveLength(2)
      await runtime('exited')
      expect(Source.instances[1]?.closed).toBe(true)
      expect(container.textContent).toContain('已退出')
      expect(request.mock.calls.length).toBeGreaterThan(0)
      for (const [url, init] of request.mock.calls) {
        expect(url).toBe('/lumo/api/run-tree')
        expect(init?.method ?? 'GET').toBe('GET')
      }
    } finally { await act(async () => root.unmount()) }
  })
  it('shows before/after diagnostics and keeps successor Ask routing after snapshot reconnect', async () => {
    vi.stubGlobal('EventSource', Source)
    const step = { phase: 'starting', fromRun: 'original', fromNode: 'worker-a', toRun: 'successor', toNode: 'worker-b', checkpointEvents: 4, startedAt: 100, updatedAt: 150 }
    const node = { id: 'subagent:original', kind: 'subagent', title: 'worker', sessionId: 'original', status: 'running', askIds: [], handoffs: [step] }
    const snap = { seq: 1, nodes: [node] }
    vi.stubGlobal('fetch', async (path: string) => new Response(JSON.stringify(path === '/lumo/api/run-tree' ? snap : { asks: [] })))
    const container = document.createElement('div')
    const root = createRoot(container)
    try {
      await act(async () => root.render(<RunTreePanel tasks={[]} />))
      const source = Source.instances[0]!
      await act(async () => container.querySelector<HTMLButtonElement>('.lumo-run-tree-node')!.click())
      const detail = container.querySelector('[aria-label="远程恢复记录"]')!
      expect(detail.textContent).toContain('等待接管')
      expect(detail.textContent).toContain('未确认启动')
      expect(detail.textContent).toContain('4 条事件')
      expect([...detail.querySelectorAll('code')].map(el => el.textContent)).toEqual(['original', 'successor'])
      expect(detail.textContent).toMatch(/恢复前worker-a.*恢复后worker-b/u)
      const unknown = { ...step, phase: 'stop_unknown', acceptedAt: 250, updatedAt: 300 }
      await act(async () => source.emit('delta', { seq: 2, event: { type: 'node.upsert', node: { id: node.id, kind: node.kind, handoffs: [unknown] } } }))
      expect(detail.textContent).toContain('取消未确认')
      expect(detail.textContent).toContain('150 ms')
      expect(detail.textContent).not.toContain('已停止')
      snap.seq = 3
      node.handoffs = [{ ...unknown, phase: 'running' }]
      await act(async () => source.emit('hello', { seq: 3 }))
      await act(async () => source.emit('delta', { seq: 4, event: { type: 'ask.pending', askId: 'a', sessionRef: 'successor' } }))
      expect(detail.textContent).toContain('已接管')
      expect(container.querySelector('.lumo-run-tree-node')!.textContent).toContain('等待人工')
    } finally { await act(async () => root.unmount()) }
  })
  it('keeps EventSource reconnect enabled and fetches a snapshot on each hello', async () => {
    vi.stubGlobal('EventSource', Source)
    const request = vi.fn(async (path: string) => new Response(JSON.stringify(path === '/lumo/api/run-tree' ? { seq: 0, nodes: [] } : { asks: [] })))
    vi.stubGlobal('fetch', request)
    const container = document.createElement('div'); document.body.append(container)
    const root = createRoot(container)
    try {
      await act(async () => root.render(<RunTreePanel tasks={[]} />))
      const source = Source.instances[0]!
      const before = request.mock.calls.filter(([path]) => path === '/lumo/api/run-tree').length
      await act(async () => source.onerror?.())
      expect(source.closed).toBe(false)
      expect(container.textContent).toContain('正在自动重连')
      await act(async () => source.emit('hello', { seq: 0 }))
      expect(request.mock.calls.filter(([path]) => path === '/lumo/api/run-tree').length).toBe(before + 1)
      await act(async () => source.emit('hello', { seq: 0 }))
      expect(request.mock.calls.filter(([path]) => path === '/lumo/api/run-tree').length).toBe(before + 2)
      await act(async () => root.unmount())
      expect(source.closed).toBe(true)
    } finally { container.remove() }
  })
})
