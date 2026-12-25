import { describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isDeepStrictEqual } from 'node:util'
import { createAutomationTriggers, automationTriggerHandler, loadTriggerMemory, type AutomationOptions } from '../src/automation-trigger.ts'
import { parseAutomationState, type AutomationState, type AutomationStore } from '../src/automation-store.ts'
import { parseAutomationTrigger, parseMemoryReference } from '../../../shared/seam-contracts/automation-trigger.ts'
import type { ThreadRow } from '../src/thread.ts'

const thread: ThreadRow = { id: 'thread', realm: 'r', project_id: 'p', task_id: 'task', coordinator_session_ref: 'parent', session_ref: 'session', node_id: 'node', workspace: 'thread/thread/', state: 'idle', created_at: '2026-12-08T00:00:00Z', updated_at: '2026-12-08T00:00:00Z' }
const event = { binding_id: 'b', event_id: 'e1', kind: 'ci-failure', session_ref: 'session', run_id: 'ci1', text: 'test failed' }
function fixture(overrides: Partial<AutomationOptions> = {}) {
  const data = new Map<string, AutomationState>()
  const store: AutomationStore = {
    async read(id) { return structuredClone(data.get(id)) },
    async compare(id, before, after) { if (!isDeepStrictEqual(data.get(id), before)) return false; data.set(id, structuredClone(after)); return true },
  }
  const run = vi.fn(async (_thread, attempt, _prompt, record) => { await record('a'.repeat(64)); return { runId: `run-${attempt}`, summary: 'fixed' } })
  const options: AutomationOptions = { bindings: [{ id: 'b', threadId: 'thread', maxRepairAttempts: 2 }], store: () => store,
    thread: async () => thread, authorize: vi.fn(async () => {}), query: () => undefined, authorizeMemory: vi.fn(async () => {}), run, ...overrides }
  return { data, store, options, run, service: createAutomationTriggers(options) }
}

describe('durable automation repair loop', () => {
  it('executes once and replays the durable receipt after restart', async () => {
    const f = fixture(), first = await f.service.receive(event)
    expect(first).toMatchObject({ state: 'completed', attempt: 1 })
    expect(await createAutomationTriggers(f.options).receive(event)).toEqual(first)
    expect(f.run).toHaveBeenCalledTimes(1)
    await expect(f.service.receive({ ...event, text: 'changed' })).rejects.toThrow('different content')
  })
  it('uses one cumulative repair bound even when CI run IDs change', async () => {
    const f = fixture()
    await f.service.receive(event)
    expect(await f.service.receive({ ...event, event_id: 'e2', run_id: 'ci2' })).toMatchObject({ state: 'completed', attempt: 2 })
    expect(await f.service.receive({ ...event, event_id: 'e3', run_id: 'ci3' })).toMatchObject({ state: 'limit-reached', attempt: 2 })
    expect(f.run).toHaveBeenCalledTimes(2)
  })
  it('remembers a successful CI result and ignores late failures for it', async () => {
    const f = fixture()
    await f.service.receive({ ...event, kind: 'ci-success', text: '' })
    expect(await f.service.receive({ ...event, event_id: 'late' })).toMatchObject({ state: 'ci-passed' })
    expect(f.run).not.toHaveBeenCalled()
  })
  it('keeps uncertain execution fenced across restart and reconciles only its exact recorded round', async () => {
    const run = vi.fn(async (_thread, _attempt, _prompt, record) => { await record('b'.repeat(64)); throw new Error('response lost') })
    const f = fixture({ run }), first = await f.service.receive(event)
    expect(first.state).toBe('uncertain')
    expect((await createAutomationTriggers(f.options).receive(event)).state).toBe('uncertain')
    await expect(f.service.receive({ ...event, event_id: 'e2' })).rejects.toThrow('uncertain')
    const reconcile = vi.fn(async () => ({ state: 'completed' as const, runId: 'run-1', summary: 'durable' }))
    expect(await createAutomationTriggers({ ...f.options, reconcile }).receive(event)).toMatchObject({ state: 'completed', summary: 'durable' })
    expect(reconcile).toHaveBeenCalledWith(thread, first, 'b'.repeat(64)); expect(run).toHaveBeenCalledTimes(1)
  })
  it('accepts CI success during an active repair without losing either receipt', async () => {
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const f = fixture({ run: async (_thread, _attempt, _prompt, record) => { await record('a'.repeat(64)); await pending; return { runId: 'r' } } })
    const repairing = f.service.receive(event)
    await vi.waitFor(() => expect(f.data.get('b')?.active).toBeTruthy())
    expect(await f.service.receive({ ...event, event_id: 'passed', kind: 'ci-success', text: '' })).toMatchObject({ state: 'ci-passed' })
    finish(); expect((await repairing).state).toBe('completed')
    expect(Object.keys(f.data.get('b')!.receipts)).toHaveLength(2)
  })
  it('deduplicates racing delivery using durable CAS', async () => {
    const f = fixture()
    const results = await Promise.allSettled([f.service.receive(event), f.service.receive(event)])
    expect(results.some(r => r.status === 'fulfilled')).toBe(true)
    expect(f.run).toHaveBeenCalledTimes(1)
  })
  it('refreshes the round cursor after an intervening manual round', async () => {
    const cursor = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(4), f = fixture({ nextAttempt: cursor })
    await f.service.receive(event)
    expect((await f.service.receive({ ...event, event_id: 'e2' })).attempt).toBe(4)
  })
  it('rejects unavailable runners before persisting admission and checks ownership even on replay', async () => {
    const ready = vi.fn(() => { throw new Error('not ready') }), f = fixture({ ready })
    await expect(f.service.receive(event)).rejects.toThrow('not ready'); expect(f.data.size).toBe(0)
    ready.mockImplementation(() => {}); await f.service.receive(event)
    f.options.authorize = async () => { throw new Error('revoked') }
    await expect(f.service.receive(event)).rejects.toThrow('revoked'); expect(f.run).toHaveBeenCalledTimes(1)
  })
  it('rejects duplicate Thread bindings and payload-selected target sessions', async () => {
    expect(() => fixture({ bindings: [{ id: 'a', threadId: 't' }, { id: 'b', threadId: 't' }] })).toThrow('binding')
    await expect(fixture().service.receive({ ...event, session_ref: 'other' })).rejects.toThrow('configured Thread')
  })
  it('fails closed on malformed identities and corrupt persistent state', () => {
    for (const patch of [{ binding_id: undefined }, { event_id: null }, { run_id: {} }, { session_ref: 1 }]) expect(() => parseAutomationTrigger({ ...event, ...patch })).toThrow()
    expect(() => parseMemoryReference({ from_seq: 0, to_seq: 1 })).toThrow()
    expect(() => parseAutomationState({ nextAttempt: 1, repairAttempts: -1, receipts: {}, ciRuns: {} })).toThrow()
    expect(() => parseAutomationState({ nextAttempt: 1, repairAttempts: 0, active: 'a'.repeat(64), receipts: {}, ciRuns: {} })).toThrow()
  })
})

describe('bounded cross-trigger memory', () => {
  const reference = { session_id: 'session', from_seq: 0, to_seq: 1 }
  const rows = [
    { sessionRef: 'session', seq: 0, time: 1, type: 'user/message', payload: { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'prior request' }] } } },
    { sessionRef: 'session', seq: 1, time: 2, type: 'tool/result', payload: { type: 'tool/result', data: { role: 'assistant', content: [{ type: 'text', text: 'secret tool output' }] } } },
  ]
  it('projects only conversational text and checks ownership', async () => {
    const f = fixture({ query: () => ({ queryWithStaleness: async () => ({ kind: 'fresh', records: rows }) }) })
    expect(await loadTriggerMemory(reference, thread, f.options.bindings[0]!, f.options)).toBe('[{"role":"user","text":"prior request"}]')
    expect(f.options.authorizeMemory).toHaveBeenCalledWith('session', thread)
  })
  it('rejects cross-cluster, unbound, stale and incomplete history', async () => {
    const f = fixture({ query: () => ({ queryWithStaleness: async () => ({ kind: 'fresh', records: rows.slice(0, 1) }) }) })
    const read = (ref = reference) => loadTriggerMemory(ref, thread, f.options.bindings[0]!, f.options)
    await expect(read({ ...reference, cluster_id: 'foreign' } as typeof reference)).rejects.toThrow('Cross-cluster')
    await expect(read({ ...reference, session_id: 'other' })).rejects.toThrow('configured binding')
    await expect(read()).rejects.toThrow('incomplete')
    f.options.query = () => ({ queryWithStaleness: async () => ({ kind: 'stale', reason: 'replication-lag', replicaHead: 0, liveHead: 1, lag: 1 }) })
    await expect(read()).rejects.toThrow('stale')
  })
})


describe('automation service boundary', () => {
  async function send(headers: Record<string, string>, body: string) {
    const receive = vi.fn().mockResolvedValue({ event_id: 'e1', session_ref: 'session', state: 'completed', attempt: 1, summary: 'done' })
    const handler = automationTriggerHandler({ token: 'service', realm: 'r', userId: 'user', projectId: 'p', receive })
    const req = Object.assign(Readable.from([body]), { headers, method: 'POST', url: '/lumo/runtime/automation-triggers' }) as IncomingMessage
    let status = 0
    await handler(req, { writeHead(code: number) { status = code }, end() {} } as ServerResponse)
    return { status, receive }
  }
  const headers = { authorization: 'Bearer service', 'x-lumo-realm': 'r', 'x-lumo-user': 'user', 'x-lumo-project': 'p' }
  it('requires the deployment service token and exact identity tuple', async () => {
    const unauthenticated = await send({ ...headers, authorization: 'Bearer wrong' }, JSON.stringify(event))
    expect(unauthenticated.status).toBe(401); expect(unauthenticated.receive).not.toHaveBeenCalled()
    for (const name of ['x-lumo-realm', 'x-lumo-user', 'x-lumo-project']) {
      const result = await send({ ...headers, [name]: 'other' }, JSON.stringify(event))
      expect(result.status).toBe(403); expect(result.receive).not.toHaveBeenCalled()
    }
    expect((await send(headers, JSON.stringify(event))).status).toBe(200)
  })
  it('bounds body size before dispatch and rejects malformed JSON', async () => {
    const large = await send(headers, 'x'.repeat(128001)); expect(large.status).toBe(413); expect(large.receive).not.toHaveBeenCalled()
    const invalid = await send(headers, '{'); expect(invalid.status).toBe(409); expect(invalid.receive).not.toHaveBeenCalled()
  })
})
