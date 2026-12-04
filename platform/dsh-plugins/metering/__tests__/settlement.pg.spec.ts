import { describe, expect, it } from 'vitest'
import { PgMeteringSeam } from '../src/pg-meter.ts'
import { schemaDsn } from './pg-schema.ts'
import type { MeterContext, MeterIntentInput } from '../../../shared/seam-contracts/metering.ts'

const base = process.env.METERING_TEST_DSN
const context: MeterContext = { userId: 'u', deptId: 'd', role: 'viewer', projectId: 'p', agentId: 'a', componentId: 'c', feature: 'test', sessionRef: 'run' }
const input: MeterIntentInput = { context, traceId: 'trace', logicalModel: 'logical', actualModel: 'native', deploymentId: 'deployment', rateIn: 100, rateOut: 100, strict: true, maxTokens: 1000 }
async function fresh() {
  const meter = new PgMeteringSeam(await schemaDsn(base!, 'durable_meter_test'))
  await meter.init()
  await meter.raw('TRUNCATE llm_meter_intents,usage_event_outbox,usage_ledger,budget_trees,budget_scope_caps')
  await meter.raw("INSERT INTO budget_trees(kind,id,budget) VALUES('user','u',1000000),('project','p',1000000)")
  await meter.setCap('governed-run', 'run', 10)
  return meter
}
describe.skipIf(!base)('durable metering PG lifecycle', () => {
  it('reclaims abandoned preparation after restart and refuses expired dispatch while keeping dispatched liabilities', async () => {
    const meter = await fresh()
    try {
      const prepared = await meter.durable.begin(input)
      await meter.raw("UPDATE llm_meter_intents SET created_at=now()-interval '1 day' WHERE id=$1", [prepared.ledgerRef])
      await expect(meter.durable.dispatch(prepared.ledgerRef)).rejects.toThrow('not dispatchable')
      await meter.init()
      await meter.durable.retry()
      const next = await meter.durable.begin(input)
      expect(next.approved).toBe(true)
      await meter.durable.dispatch(next.ledgerRef)
      await meter.raw("UPDATE llm_meter_intents SET created_at=now()-interval '1 day',prepared_expires_at=now()-interval '1 day' WHERE id=$1", [next.ledgerRef])
      await meter.durable.retry()
      expect((await meter.durable.begin(input)).approved).toBe(false)
      expect(await meter.raw('SELECT phase FROM llm_meter_intents WHERE id=$1', [next.ledgerRef])).toEqual([{ phase: 'dispatched' }])
    } finally { await meter.close() }
  })
  it('serializes concurrent cap reservations, releases only pre-dispatch, and settles once with quote snapshot', async () => {
    const meter = await fresh()
    try {
      const results = await Promise.all(Array.from({ length: 12 }, () => meter.durable.begin(input)))
      expect(results.filter(r => r.approved)).toHaveLength(1)
      const first = results.find(r => r.approved)!
      await meter.durable.release(first.ledgerRef)
      const accepted = await meter.durable.begin(input)
      expect(accepted.approved).toBe(true)
      await meter.durable.dispatch(accepted.ledgerRef)
      await meter.durable.release(accepted.ledgerRef)
      expect((await meter.durable.begin(input)).approved).toBe(false)
      await meter.durable.observe(accepted.ledgerRef, { state: 'unknown', upstreamRequestId: 'up-1' })
      expect(await meter.raw('SELECT * FROM usage_event_outbox')).toHaveLength(0)
      const usage = { state: 'known' as const, inputTokens: 500, outputTokens: 100, upstreamRequestId: 'up-1' }
      expect(await meter.durable.settle(accepted.ledgerRef, usage, 'admin', 'provider invoice')).toBe(true)
      expect(await meter.durable.settle(accepted.ledgerRef, usage, 'admin', 'provider invoice')).toBe(false)
      const rows = await meter.raw('SELECT payload FROM usage_event_outbox')
      expect(rows).toHaveLength(1)
      expect(rows[0]!.payload).toMatchObject({ costUsd: 0.06, model: 'native', deploymentId: 'deployment', rateIn: 100, upstreamRequestId: 'up-1' })
      expect(await meter.balance({ kind: 'user', id: 'u' })).toBe(999400)
      expect(await meter.spentCents('governed-run', 'run')).toBe(6)
      expect((await meter.durable.begin(input)).approved).toBe(false)
    } finally { await meter.close() }
  })
  it('preserves observed usage through a failed accounting transaction and retries exactly once', async () => {
    const meter = await fresh()
    try {
      const admitted = await meter.durable.begin({ ...input, strict: false })
      await meter.durable.dispatch(admitted.ledgerRef)
      await meter.raw(`CREATE OR REPLACE FUNCTION reject_test_accounting() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'temporary accounting outage'; END $$;
        CREATE TRIGGER reject_accounting BEFORE INSERT ON usage_event_outbox FOR EACH ROW EXECUTE FUNCTION reject_test_accounting()`)
      await expect(meter.durable.observe(admitted.ledgerRef, { state: 'known', inputTokens: 0, outputTokens: 0 })).rejects.toThrow('temporary accounting outage')
      expect((await meter.raw('SELECT phase,usage_state FROM llm_meter_intents'))[0]).toMatchObject({ phase: 'pending', usage_state: 'known' })
      expect(await meter.balance({ kind: 'user', id: 'u' })).toBe(1000000)
      await meter.raw('DROP TRIGGER reject_accounting ON usage_event_outbox')
      expect(await meter.durable.retry()).toBe(1)
      expect(await meter.durable.retry()).toBe(0)
      expect((await meter.raw('SELECT payload FROM usage_event_outbox'))[0]!.payload.costUsd).toBe(0)
    } finally { await meter.raw('DROP TRIGGER IF EXISTS reject_accounting ON usage_event_outbox'); await meter.close() }
  })
  it('fills a missing rate only with authorized reconciliation evidence', async () => {
    const meter = await fresh()
    try {
      const admitted = await meter.durable.begin({ ...input, strict: false, rateIn: undefined, rateOut: undefined })
      await meter.durable.dispatch(admitted.ledgerRef)
      await meter.durable.observe(admitted.ledgerRef, { state: 'known', inputTokens: 10, outputTokens: 2 })
      expect(await meter.raw('SELECT * FROM usage_event_outbox')).toHaveLength(0)
      expect(await meter.durable.settle(admitted.ledgerRef, { state: 'known', inputTokens: 10, outputTokens: 2, rateIn: 7, rateOut: 20 }, 'admin', 'invoice rate')).toBe(true)
      expect((await meter.raw('SELECT payload FROM usage_event_outbox'))[0]!.payload.costUsd).toBe(0.00011)
    } finally { await meter.close() }
  })
  it('keeps partial usage pending and requires reconciliation evidence', async () => {
    const meter = await fresh()
    try {
      const admitted = await meter.durable.begin(input)
      await meter.durable.dispatch(admitted.ledgerRef)
      await meter.durable.observe(admitted.ledgerRef, { state: 'estimated', inputTokens: 10, outputTokens: 4 })
      expect(await meter.durable.retry()).toBe(0)
      expect(await meter.raw('SELECT * FROM usage_event_outbox')).toHaveLength(0)
      await expect(meter.durable.settle(admitted.ledgerRef, { state: 'known', inputTokens: 10, outputTokens: 4 }, '', '')).rejects.toThrow('evidence')
    } finally { await meter.close() }
  })
})
