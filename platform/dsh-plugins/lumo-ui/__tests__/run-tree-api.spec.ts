import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { REMOTE_HANDOFF_EVENT, type RunTreeDelta } from '../../../shared/seam-contracts/run-tree.ts'
import { askEvents, handleRunTreeRoute, linkEvents, registerRunTreeCollector, RunTreeStore } from '../src/run-tree-api.ts'

function fakeRes() {
  const out = { status: 0, body: '' }
  const res = { writeHead: (s: number) => { out.status = s; return res }, end: (b?: string) => { out.body = b ?? '' }, write: () => true } as unknown as ServerResponse
  return { res, out }
}
const deps = (body: unknown) => ({ readBody: async () => Buffer.from(JSON.stringify(body)) })

describe('run-tree api', () => {
  it('replays bounded handoffs, aliases successor sessions, and keeps late cleanup separate from DSH status', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lumo-run-tree-'))
    try {
      const file = join(dir, 'events.jsonl')
      const store = new RunTreeStore(file)
      const ctx = new EventEmitter()
      registerRunTreeCollector(ctx as never, store)
      const deltas: RunTreeDelta[] = []
      store.subscribe(delta => deltas.push(delta))
      const life = { runId: 'dsh', provider: 'lumo-remote', parentSessionId: 'root', id: 'c1' }
      const step = { phase: 'hung', fromRun: 'c1', fromNode: 'node1', toRun: 'c2', toNode: 'node2', checkpointEvents: 8, startedAt: 10, acceptedAt: 20, updatedAt: 30 }
      const next = { ...step, phase: 'stop_unknown', fromRun: 'c2', fromNode: 'node2', toRun: 'c3', toNode: 'node3', startedAt: 40, acceptedAt: 50, updatedAt: 60 }
      const send = (steps: unknown[]) => ctx.emit(REMOTE_HANDOFF_EVENT, { childSessionId: 'c1', steps, prompt: 'secret' })
      for (const steps of [[null], [next], [step, step], [{ ...step, checkpointEvents: -1 }], [{ ...step, toNode: 'node1' }], [{ ...step, phase: 'oops' }]]) send(steps)
      expect(deltas).toHaveLength(0)
      send([{ ...step, phase: 'running', seed: 'secret' }])
      ctx.emit('subagent/start', life)
      send([step, { ...next, transportError: 'secret' }])
      ctx.emit('subagent/start', { ...life, id: 'nested', parentSessionId: 'c3' })
      store.apply({ type: 'ask.pending', askId: 'question', sessionRef: 'c3' })
      expect(store.snapshot({ sessionIds: ['c2'] }).nodes).toMatchObject([
        { id: 'subagent:c1', title: 'lumo-remote', status: 'awaiting_ask', handoffs: [step, next], askIds: ['question'] },
        { id: 'subagent:nested', parentId: 'subagent:c1' },
      ])
      ctx.emit('subagent/end', { ...life, stopReason: 'aborted' })
      send([step, { ...next, phase: 'stop_pending', updatedAt: 70 }])
      const seq = store.snapshot().seq
      send([step])
      send([step, next])
      send([step, { ...next, toRun: 'nested', updatedAt: 80 }])
      expect(store.snapshot().seq).toBe(seq)
      expect(store.snapshot().nodes[0]).toMatchObject({ status: 'cancelled', handoffs: [step, { phase: 'stop_pending' }] })
      expect(deltas.at(-1)?.event).toMatchObject({ type: 'node.upsert', node: { id: 'subagent:c1', handoffs: [step, { phase: 'stop_pending' }] } })
      expect(JSON.stringify(deltas)).not.toContain('secret')
      expect(readFileSync(file, 'utf8')).not.toContain('secret')
      expect(new RunTreeStore(file).snapshot({ sessionIds: ['c3'] })).toEqual(store.snapshot())
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it('ignores unrelated paths and 503 without store', async () => {
    const { res, out } = fakeRes()
    expect(await handleRunTreeRoute({ method: 'GET', url: '/' } as IncomingMessage, res, '/lumo/api/asks', new RunTreeStore(), deps({}))).toBe(false)
    expect(await handleRunTreeRoute({ method: 'GET', url: '/' } as IncomingMessage, res, '/lumo/api/run-tree', undefined, deps({}))).toBe(true)
    expect(out.status).toBe(503)
  })
  it('collects dsh subagent lifecycle and links to run via session_ref', async () => {
    const store = new RunTreeStore()
    const handlers: Record<string, (info: unknown) => void> = {}
    registerRunTreeCollector({ on: (name: string, fn: (info: unknown) => void) => { handlers[name] = fn; return () => {} } } as never, store)
    await handleRunTreeRoute({ method: 'POST', url: '' } as IncomingMessage, fakeRes().res, '/lumo/api/run-tree/links', store,
      deps({ nodes: [{ id: 'task:t1', kind: 'task', title: 'T' }, { id: 'run:r1', kind: 'run', parentId: 'task:t1', sessionId: 's1', status: 'running' }] }))
    handlers['subagent/start']!({ runId: 'x', provider: 'acp', parentSessionId: 's1', id: 'c1' })
    handlers['subagent/end']!({ runId: 'x', provider: 'acp', parentSessionId: 's1', id: 'c1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'done' }] })
    const { res, out } = fakeRes()
    await handleRunTreeRoute({ method: 'GET', url: '/lumo/api/run-tree?rootTaskId=task:t1' } as IncomingMessage, res, '/lumo/api/run-tree', store, deps({}))
    const snap = JSON.parse(out.body) as { nodes: Array<{ id: string; parentId?: string; status: string; detail?: string }> }
    const child = snap.nodes.find(n => n.id === 'subagent:c1')!
    expect(child.parentId).toBe('run:r1')
    expect(child.status).toBe('succeeded')
    expect(child.detail).toBe('done')
  })
  it('validates link and ask bodies', () => {
    expect(typeof linkEvents({ nodes: [{ id: 'a b', kind: 'task' }] })).toBe('string')
    expect(typeof linkEvents({ nodes: [{ id: 'x', kind: 'subagent' }] })).toBe('string')
    expect(typeof askEvents({ askId: 'connector:1', state: 'maybe' })).toBe('string')
    expect(askEvents({ askId: 'connector:1', state: 'pending', sessionRef: 's1' })).toEqual([{ type: 'ask.pending', askId: 'connector:1', sessionRef: 's1' }])
  })
  it('notifies subscribers with monotonic seq', () => {
    const store = new RunTreeStore()
    const seen: number[] = []
    const off = store.subscribe(d => seen.push(d.seq))
    store.apply({ type: 'node.upsert', node: { id: 'task:a', kind: 'task' } })
    store.apply({ type: 'node.upsert', node: { id: 'task:b', kind: 'task' } })
    off()
    store.apply({ type: 'node.upsert', node: { id: 'task:c', kind: 'task' } })
    expect(seen).toEqual([1, 2])
  })
  it('publishes the current node for a stale Ask event after a client reconnects', () => {
    const store = new RunTreeStore()
    store.apply({ type: 'node.upsert', node: { id: 'subagent:c1', kind: 'subagent', sessionId: 'c1', status: 'running', title: 'worker' } })
    store.apply({ type: 'ask.resolved', askId: 'q1', sessionRef: 'c1' })
    let observed: unknown
    store.subscribe(delta => { observed = delta.event })
    store.apply({ type: 'ask.pending', askId: 'q1', sessionRef: 'c1' })
    expect(observed).toMatchObject({ type: 'node.upsert', node: { id: 'subagent:c1', status: 'running', askIds: [] } })
  })
  it('prunes completed leaves without detaching an active descendant from its parent', () => {
    const store = new RunTreeStore(undefined, 3)
    store.apply({ type: 'subagent.start', runId: 'parent-run', childSessionId: 'parent', parentSessionId: 'root', provider: 'p', at: '2026-01-01T00:00:00Z' })
    store.apply({ type: 'subagent.end', runId: 'parent-run', childSessionId: 'parent', parentSessionId: 'root', provider: 'p', stopReason: 'completed', at: '2026-01-01T00:00:01Z' })
    store.apply({ type: 'subagent.start', runId: 'child-run', childSessionId: 'child', parentSessionId: 'parent', provider: 'p', at: '2026-01-01T00:00:02Z' })
    store.apply({ type: 'subagent.start', runId: 'old-run', childSessionId: 'old', parentSessionId: 'root', provider: 'p', at: '2025-01-01T00:00:00Z' })
    store.apply({ type: 'subagent.end', runId: 'old-run', childSessionId: 'old', parentSessionId: 'root', provider: 'p', stopReason: 'completed', at: '2025-01-01T00:00:01Z' })
    store.apply({ type: 'subagent.start', runId: 'new-run', childSessionId: 'new', parentSessionId: 'root', provider: 'p', at: '2026-01-01T00:00:03Z' })
    expect(store.snapshot().nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'subagent:parent', status: 'succeeded' }),
      expect.objectContaining({ id: 'subagent:child', parentId: 'subagent:parent', status: 'running' }),
    ]))
    expect(store.snapshot().nodes.some(node => node.id === 'subagent:old')).toBe(false)
  })
  it('does not prune the node changed by the event that crosses the limit', () => {
    const store = new RunTreeStore(undefined, 1)
    store.apply({ type: 'subagent.start', runId: 'active-run', childSessionId: 'active', parentSessionId: 'root', provider: 'p', at: '2026-01-01T00:00:00Z' })
    store.apply({ type: 'subagent.start', runId: 'new-run', childSessionId: 'new', parentSessionId: 'root', provider: 'p', at: '2026-01-01T00:00:01Z' })
    store.apply({ type: 'subagent.end', runId: 'new-run', childSessionId: 'new', parentSessionId: 'root', provider: 'p', stopReason: 'completed', at: '2026-01-01T00:00:02Z' })
    expect(store.snapshot().nodes).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'subagent:new', status: 'succeeded' })]))
  })
  it('keeps SSE alive after request completion and cleans up on response close', async () => {
    vi.useFakeTimers()
    try {
      const store = new RunTreeStore()
      const req = Object.assign(new EventEmitter(), { method: 'GET', url: '/lumo/api/run-tree/events' })
      const res = Object.assign(new EventEmitter(), { writeHead: vi.fn(), write: vi.fn(() => true) })
      await handleRunTreeRoute(req as IncomingMessage, res as unknown as ServerResponse, req.url, store, deps({}))
      req.emit('close')
      store.apply({ type: 'node.upsert', node: { id: 'task:a', kind: 'task' } })
      expect(res.write).toHaveBeenCalledTimes(2)
      res.emit('close')
      store.apply({ type: 'node.upsert', node: { id: 'task:b', kind: 'task' } })
      expect(res.write).toHaveBeenCalledTimes(2)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

})
