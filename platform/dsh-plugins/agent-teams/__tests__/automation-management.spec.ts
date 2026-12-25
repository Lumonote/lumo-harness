import { describe, expect, it, vi } from 'vitest'
import { isDeepStrictEqual } from 'node:util'
import { createAutomationTriggers, loadTriggerMemory, type AutomationOptions } from '../src/automation-trigger.ts'
import { parseAutomationState, type AutomationState, type AutomationStore } from '../src/automation-store.ts'
import type { ThreadRow } from '../src/thread.ts'
const thread = { id: 't', session_ref: 's', realm: 'r', project_id: 'p' } as ThreadRow
const event = { binding_id: 'b', event_id: 'e', kind: 'ci-failure', run_id: 'ci', session_ref: 's', text: 'failure' }
function fixture() {
  const data = new Map<string, AutomationState>()
  const store: AutomationStore = { async read(id) { return parseAutomationState(data.get(id)) }, async compare(id, before, after) { if (!isDeepStrictEqual(data.get(id), before)) return false; data.set(id, parseAutomationState(after)!); return true } }
  const options: AutomationOptions = { bindings: [{ id: 'b', threadId: 't', maxRepairAttempts: 2 }], store: () => store, thread: async () => thread, authorize: vi.fn(async () => {}), authorizeMemory: vi.fn(async () => {}), query: () => ({ queryWithStaleness: async () => ({ kind: 'fresh', records: [{ sessionRef: 's', seq: 1, time: 1, type: 'user/message', payload: { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'remember me' }] } } }] }) }), run: vi.fn(async (_thread, attempt, _prompt, record) => { await record('a'.repeat(64)); return { runId: `run${attempt}` } }) }
  const service = createAutomationTriggers(options)
  const manage = async (patch: Record<string, unknown>, id = 'b') => service.management.manage(id, { version: (await service.management.get(id)).version, reason: 'owner reviewed', ...patch }, (ref, binding) => loadTriggerMemory(ref, thread, binding, options))
  return { data, options, service, manage }
}
describe('automation lifecycle and persistent recovery', () => {
  it('rotates frozen bindings without resetting cumulative budget or historical receipts', async () => {
    const f = fixture(); await f.service.receive(event); await f.manage({ action: 'archive' })
    expect(await f.service.receive(event)).toMatchObject({ state: 'completed' })
    await expect(f.service.receive({ ...event, event_id: 'new' })).rejects.toThrow('archived')
    expect(await f.manage({ action: 'rotate', successorId: 'next' })).toMatchObject({ remainingRepairs: 1, receiptCount: 0 })
    const restarted = createAutomationTriggers(f.options)
    expect(await restarted.receive({ ...event, binding_id: 'next' })).toMatchObject({ state: 'completed', attempt: 1 })
    expect(await restarted.receive({ ...event, binding_id: 'next', event_id: 'second' })).toMatchObject({ state: 'completed', attempt: 2 })
    expect(await restarted.receive({ ...event, binding_id: 'next', event_id: 'third', run_id: 'changed' })).toMatchObject({ state: 'limit-reached' })
    expect((await restarted.management.list()).items).toHaveLength(2)
    await expect(f.manage({ action: 'budget', maxRepairAttempts: 9 })).rejects.toThrow('successor')
  })
  it('recovers reserved successor creation without exposing an unfunded generation', async () => {
    const f = fixture(); await f.service.receive(event); await f.manage({ action: 'archive' }); await f.manage({ action: 'rotate', successorId: 'next' }); f.data.delete('next')
    expect((await f.service.management.list()).items).toHaveLength(1)
    expect(await f.service.management.get('b')).toMatchObject({ successorReady: false })
    await expect(createAutomationTriggers(f.options).receive({ ...event, binding_id: 'next' })).rejects.toThrow('unavailable')
    expect(await f.manage({ action: 'rotate', successorId: 'next', version: 'lost-response' })).toMatchObject({ remainingRepairs: 1 })
  })
  it('rejects stale management and unauthorized reads and preserves spent budget', async () => {
    const f = fixture(), first = await f.service.management.get('b'); await f.service.receive(event)
    await expect(f.manage({ action: 'budget', version: first.version, maxRepairAttempts: 4 })).rejects.toThrow('changed')
    await expect(f.manage({ action: 'budget', maxRepairAttempts: 0 })).rejects.toThrow('Budget')
    await f.manage({ action: 'budget', maxRepairAttempts: 3 })
    expect((await f.service.management.get('b')).state?.audit?.[0]).toMatchObject({ action: 'budget', reason: 'owner reviewed' })
    f.options.authorize = async () => { throw Error('revoked') }; await expect(f.service.management.list()).rejects.toThrow('revoked')
  })
  it('reconciles only terminal durable evidence without running again', async () => {
    const f = fixture(); f.options.run = vi.fn(async (_t, _a, _p, record) => { await record('a'.repeat(64)); throw Error('lost') })
    expect((await f.service.receive(event)).state).toBe('uncertain')
    await expect(f.manage({ action: 'dismiss-unadmitted', eventId: 'e' })).rejects.toThrow('Admitted')
    f.options.reconcile = async () => undefined; await expect(f.manage({ action: 'reconcile', eventId: 'e' })).rejects.toThrow('not terminal')
    f.options.reconcile = async () => ({ state: 'completed', runId: 'run1', summary: 'confirmed' }); await f.manage({ action: 'reconcile', eventId: 'e' })
    expect((await f.service.management.get('b')).pending).toEqual([]); expect(f.options.run).toHaveBeenCalledTimes(1)
  })
  it('fences late admission after a pre-admission interruption without refunding budget', async () => {
    const f = fixture(); let late: ((hash: string) => Promise<void>) | undefined
    f.options.run = async (_t, _a, _p, record) => { late = record; throw Error('before admission') }; await f.service.receive(event)
    expect((await f.service.management.get('b')).pending[0]).toMatchObject({ admitted: false, actions: ['dismiss-unadmitted'] })
    await f.manage({ action: 'dismiss-unadmitted', eventId: 'e' }); await expect(late!('a'.repeat(64))).rejects.toThrow('ownership changed')
    expect((await f.service.management.get('b')).remainingRepairs).toBe(1); expect(await f.service.receive(event)).toMatchObject({ state: 'failed' })
  })
  it('injects reviewed memory, persists its sources and enforces revocation after restart', async () => {
    const f = fixture(), reference = { session_id: 's', from_seq: 1, to_seq: 1 }
    await f.manage({ action: 'memory-add', memoryId: 'm', label: 'Prior request', reference }); await f.service.receive({ ...event, kind: 'bot' })
    expect(vi.mocked(f.options.run).mock.calls[0]?.[2]).toContain('remember me')
    expect(Object.values((await f.service.management.get('b')).state!.receipts)[0]!.memory).toEqual([reference])
    await f.manage({ action: 'memory-revoke', memoryId: 'm' }); const restarted = createAutomationTriggers(f.options)
    await restarted.receive({ ...event, kind: 'bot', event_id: 'next' }); expect(vi.mocked(f.options.run).mock.calls[1]?.[2]).not.toContain('remember me')
    await expect(restarted.receive({ ...event, event_id: 'bypass', memory_ref: reference })).rejects.toThrow('not currently approved')
    expect((await restarted.management.get('b')).state?.memory?.[0]?.revokedAt).toEqual(expect.any(String))
  })
  it('rejects corrupt lifecycle and memory authority', () => {
    const base = { threadId: 't', sessionRef: 's', nextAttempt: 1, repairAttempts: 1, receipts: {}, ciRuns: {} }
    for (const patch of [{ successor: 'next' }, { maxRepairAttempts: 0 }, { memoryManaged: 'yes' }, { audit: [{}] }, { memory: [{ id: 'm', label: 'x', reference: {}, createdAt: new Date().toISOString() }] }]) expect(() => parseAutomationState({ ...base, ...patch })).toThrow()
  })
})
