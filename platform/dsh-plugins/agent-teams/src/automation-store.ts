import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { AutomationReceipt } from '../../../shared/seam-contracts/automation-trigger.ts'
import type { KvUnitLike, StorageFacetLike } from './store.ts'

export interface AutomationState {
  threadId: string
  sessionRef: string
  nextAttempt: number
  repairAttempts: number
  active?: string
  receipts: Record<string, { hash: string; receipt: AutomationReceipt; roundHash?: string }>
  ciRuns: Record<string, { attempts: number; passed: boolean }>
}
export interface AutomationStore {
  read(binding: string): Promise<AutomationState | undefined>
  compare(binding: string, previous: AutomationState | undefined, next: AutomationState): Promise<boolean>
}
export function parseAutomationState(value: unknown): AutomationState | undefined {
  if (value === undefined) return undefined
  const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
  if (!record(value) || typeof value.threadId !== 'string' || !value.threadId || typeof value.sessionRef !== 'string' || !value.sessionRef || !Number.isSafeInteger(value.nextAttempt) || Number(value.nextAttempt) < 1
    || !Number.isSafeInteger(value.repairAttempts) || Number(value.repairAttempts) < 0
    || !record(value.receipts) || !record(value.ciRuns) || Object.keys(value.receipts).length > 1000) throw new Error('Corrupt automation state')
  const hash = /^[a-f0-9]{64}$/u
  for (const [key, raw] of Object.entries(value.receipts)) {
    if (!hash.test(key) || !record(raw) || typeof raw.hash !== 'string' || !hash.test(raw.hash)
      || raw.roundHash !== undefined && (typeof raw.roundHash !== 'string' || !hash.test(raw.roundHash)) || !record(raw.receipt)) throw new Error('Corrupt automation receipt')
    const r = raw.receipt
    if (typeof r.event_id !== 'string' || !r.event_id || typeof r.session_ref !== 'string' || !r.session_ref
      || !['completed', 'failed', 'uncertain', 'limit-reached', 'ci-passed'].includes(String(r.state))
      || !Number.isSafeInteger(r.attempt) || Number(r.attempt) < 0 || typeof r.summary !== 'string'
      || r.run_id !== undefined && typeof r.run_id !== 'string') throw new Error('Corrupt automation receipt fields')
  }
  for (const [key, raw] of Object.entries(value.ciRuns)) {
    if (!hash.test(key) || !record(raw) || !Number.isSafeInteger(raw.attempts) || Number(raw.attempts) < 0 || typeof raw.passed !== 'boolean') throw new Error('Corrupt CI repair state')
  }
  if (value.active !== undefined && (typeof value.active !== 'string' || !hash.test(value.active) || !value.receipts[value.active])) throw new Error('Corrupt active automation admission')
  return structuredClone(value) as unknown as AutomationState
}
const writes = new WeakMap<KvUnitLike, Promise<unknown>>()

/** Cluster CAS is supplied by the storage seam; SQLite serializes one shared unit. */
export async function openAutomationStore(storage: StorageFacetLike, realm: string, requireAtomic: boolean): Promise<AutomationStore & { close(): Promise<void> }> {
  const unit = await storage.kv.open({ name: 'lumo_automation_triggers', version: 1, tables: ['bindings'], hasGlobal: false, layout: 'per-record' })
  if (requireAtomic && !unit.compareAndSetRecord) { await unit.close(); throw new Error('Automation requires atomic durable storage') }
  const key = (binding: string) => createHash('sha256').update(JSON.stringify([realm, binding])).digest('hex')
  const read = async (binding: string) => parseAutomationState(unit.getRecord ? await unit.getRecord('bindings', key(binding)) : (await unit.loadAll()).tables.bindings?.[key(binding)])
  return {
    read,
    compare(binding, previous, next) {
      parseAutomationState(next)
      if (unit.compareAndSetRecord) return unit.compareAndSetRecord('bindings', key(binding), previous, next)
      const prior = writes.get(unit) ?? Promise.resolve()
      const pending = prior.then(async () => {
        if (!isDeepStrictEqual(await read(binding), previous)) return false
        await unit.putRecord('bindings', key(binding), next)
        return true
      })
      writes.set(unit, pending.catch(() => {}))
      return pending
    },
    close: () => unit.close(),
  }
}
