import { createHash } from 'node:crypto'
import type { AutomationBinding, AutomationOptions } from './automation-trigger.ts'
import type { AutomationState } from './automation-store.ts'
import { parseMemoryReference, type MemoryReference } from '../../../shared/seam-contracts/automation-trigger.ts'

const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._:@/-]{1,200}$/u.test(value)
const version = (state: AutomationState | undefined) => createHash('sha256').update(JSON.stringify(state ?? null)).digest('hex')
export type MemoryLoader = (ref: MemoryReference, binding: AutomationBinding) => Promise<string>

/** Each generation is a separate durable record. Freeze the predecessor before
 * reserving its successor; CAS makes a crash/retry safe without cross-record transactions. */
export function createAutomationManagement(options: AutomationOptions, roots: Map<string, AutomationBinding>) {
  const storage = () => { const value = options.store(); if (!value) throw Error('Automation durable storage unavailable'); return value }
  async function resolve(id: string): Promise<AutomationBinding | undefined> {
    for (const root of roots.values()) {
      let binding = root
      for (let i = 0; i < 100; i++) {
        if (binding.id === id) return binding
        const state = await storage().read(binding.id)
        if (!state?.successor) break
        const successor = await storage().read(state.successor)
        if (!successor || successor.predecessor !== binding.id) break
        binding = { ...root, rootId: root.id, id: state.successor }
      }
    }
  }
  async function context(id: string) {
    const binding = await resolve(id)
    if (!binding) throw Error('Unknown automation binding')
    const thread = await options.thread(binding.threadId)
    if (!thread) throw Error('Automation Thread unavailable')
    await options.authorize(thread)
    const previous = await storage().read(id)
    if (previous && (previous.threadId !== thread.id || previous.sessionRef !== thread.session_ref)) throw Error('Automation binding identity changed')
    return { binding, thread, previous }
  }
  function snapshot(binding: AutomationBinding, state: AutomationState | undefined) {
    const pending = Object.values(state?.receipts ?? {}).filter(item => ['uncertain', 'limit-reached'].includes(item.receipt.state)).map(item => ({ ...item.receipt, admitted: !!item.roundHash, memory: item.memory ?? [], actions: item.receipt.state !== 'uncertain' ? [] : item.roundHash ? ['reconcile'] : ['dismiss-unadmitted'] }))
    return { id: binding.id, threadId: binding.threadId, version: version(state), status: state?.archived ? 'archived' : 'active', maxRepairAttempts: state?.maxRepairAttempts ?? binding.maxRepairAttempts ?? 3, remainingRepairs: Math.max(0, (state?.maxRepairAttempts ?? binding.maxRepairAttempts ?? 3) - (state?.repairAttempts ?? 0)), receiptCount: Object.keys(state?.receipts ?? {}).length, capacityReached: Object.keys(state?.receipts ?? {}).length >= 1000, pending, state: state ?? null }
  }
  async function get(id: string) { const { binding, previous } = await context(id); return { ...snapshot(binding, previous), successorReady: previous?.successor ? (await storage().read(previous.successor))?.predecessor === id : false } }
  return {
    resolve, get,
    async list() {
      const items = []
      for (const root of roots.values()) {
        let id: string | undefined = root.id
        for (let i = 0; id && i < 100; i++) { const item = await get(id); items.push(item); id = item.successorReady ? item.state?.successor : undefined }
      }
      return { items }
    },
    async manage(id: string, value: unknown, loadMemory: MemoryLoader) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid management request')
      const request = value as Record<string, unknown>
      if (typeof request.reason !== 'string' || !request.reason.trim() || request.reason.length > 1000) throw Error('An audit reason is required')
      const { binding, thread, previous } = await context(id)
      // A repeated rotate repairs a reserved but not yet materialized successor.
      if (previous?.successor && request.action !== 'rotate') throw Error('Binding already has a successor; manage that generation')
      if (request.version !== version(previous) && !(request.action === 'rotate' && request.successorId === previous?.successor)) throw Error('Binding changed; reload before applying management action')
      const state: AutomationState = structuredClone(previous ?? { threadId: thread.id, sessionRef: thread.session_ref, nextAttempt: 1, repairAttempts: 0, receipts: {}, ciRuns: {} })
      const now = new Date().toISOString()
      const audit = () => {
        if ((state.audit?.length ?? 0) >= 2000) throw Error('Audit capacity reached; archive and rotate the binding')
        ;(state.audit ??= []).push({ at: now, action: String(request.action), reason: request.reason as string, ...(typeof request.eventId === 'string' ? { eventId: request.eventId } : {}) })
      }
      switch (request.action) {
        case 'archive':
          if (state.archived) return get(id)
          state.archived = now; audit(); break
        case 'rotate': {
          if (!state.archived || state.active) throw Error('Archive and settle all executions before rotating')
          if (!validId(request.successorId) || request.successorId === id || roots.has(request.successorId)) throw Error('Invalid successor identity')
          if (state.successor && state.successor !== request.successorId) throw Error('A different successor is already reserved')
          if (!state.successor) {
            // Keep every created generation reachable within the bounded traversal.
            let ancestor = state.predecessor, depth = 1
            while (ancestor && depth < 100) { depth++; ancestor = (await storage().read(ancestor))?.predecessor }
            if (depth >= 100) throw Error('Binding generation capacity reached; configure a new root binding')
            if (await resolve(request.successorId) || await storage().read(request.successorId)) throw Error('Successor identity already exists')
            state.successor = request.successorId; audit()
            if (!await storage().compare(id, previous, state)) throw Error('Concurrent rotation; reload binding')
          }
          const next: AutomationState = { threadId: state.threadId, sessionRef: state.sessionRef, nextAttempt: state.nextAttempt, repairAttempts: state.repairAttempts, maxRepairAttempts: state.maxRepairAttempts ?? binding.maxRepairAttempts ?? 3, receipts: {}, ciRuns: structuredClone(state.ciRuns), predecessor: id, memory: structuredClone(state.memory ?? []), memoryManaged: state.memoryManaged ?? false, audit: [{ at: now, action: 'created-successor', reason: `Inherited budget and memory from ${id}` }] }
          const existing = await storage().read(request.successorId)
          if (!existing) await storage().compare(request.successorId, undefined, next)
          const persisted = await storage().read(request.successorId)
          if (persisted?.predecessor !== id || persisted.threadId !== state.threadId || persisted.sessionRef !== state.sessionRef) throw Error('Successor ownership differs')
          return get(request.successorId)
        }
        case 'budget': {
          const limit = request.maxRepairAttempts
          if (!Number.isSafeInteger(limit) || Number(limit) < state.repairAttempts || Number(limit) < 1 || Number(limit) > 10) throw Error('Budget must cover spent attempts and remain within 1–10')
          state.maxRepairAttempts = Number(limit); audit(); break
        }
        case 'reconcile':
        case 'dismiss-unadmitted': {
          if (!validId(request.eventId)) throw Error('Invalid event identity')
          const key = createHash('sha256').update(request.eventId).digest('hex'), entry = state.receipts[key]
          if (!entry || entry.receipt.state !== 'uncertain' || state.active !== key) throw Error('Receipt is not the active uncertain execution')
          if (request.action === 'dismiss-unadmitted') {
            if (entry.roundHash) throw Error('Admitted execution requires receipt reconciliation')
            // The runner must persist its admission hash before admitting tools.
            // This CAS removes ownership, fencing any delayed admission callback.
            entry.receipt = { ...entry.receipt, state: 'failed', summary: 'Cancelled before durable Thread admission; no retry was dispatched' }
          } else {
            if (!entry.roundHash || !options.reconcile) throw Error('No durable admission available for reconciliation')
            const result = await options.reconcile(thread, entry.receipt, entry.roundHash)
            if (!result) throw Error('Thread execution is not terminal; receipt remains fenced')
            entry.receipt = { ...entry.receipt, state: result.state, run_id: result.runId, summary: result.summary }
          }
          delete state.active; audit(); break
        }
        case 'memory-add': {
          const ref = parseMemoryReference(request.reference)
          if (!validId(request.memoryId) || typeof request.label !== 'string' || !request.label.trim() || request.label.length > 200) throw Error('Memory ID and label are required')
          if ((state.memory?.length ?? 0) >= 64 || state.memory?.some(item => item.id === request.memoryId)) throw Error('Memory identity exists or capacity reached')
          await loadMemory(ref, { ...binding, memorySessions: [...(binding.memorySessions ?? []), ref.session_id] })
          state.memoryManaged = true
          ;(state.memory ??= []).push({ id: request.memoryId, label: request.label, reference: ref, createdAt: now })
          audit(); break
        }
        case 'memory-revoke': {
          const item = state.memory?.find(item => item.id === request.memoryId)
          if (!item) throw Error('Unknown memory entry')
          state.memoryManaged = true; item.revokedAt = now; audit(); break
        }
        default: throw Error('Unknown automation management action')
      }
      if (!await storage().compare(id, previous, state)) throw Error('Concurrent management change; reload binding')
      return get(id)
    },
  }
}
