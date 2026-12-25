import { describe, it, expect } from 'vitest'
import { PgMeteringSeam } from '../src/pg-meter.ts'
import { qualityTracePrefix } from '../../../shared/seam-contracts/quality-evidence.ts'
import { schemaDsn } from './pg-schema.ts'
const dsn = process.env.METERING_TEST_DSN

describe.skipIf(!dsn)('quality evidence from settled metering intents', () => {
  it('requires all session intents settled with known price and isolates owner, realm and project', async () => {
    const meter = new PgMeteringSeam(await schemaDsn(dsn!, 'quality_evidence'))
    await meter.init()
    await meter.raw('TRUNCATE llm_meter_intents,usage_event_outbox,usage_ledger,budget_trees,budget_scope_caps')
    await meter.seedDefaultBudget('user','u',1000000)
    await meter.seedDefaultBudget('project','p',1000000)
    const input = { realm: 'r', userId: 'u', projectId: 'p', sessionRef: 'quality-session', traceId: `${qualityTracePrefix('r','u','p')}collection:worker` }
    const context = { userId: 'u', projectId: 'p', deptId: 'd', role: 'viewer', agentId: 'a', componentId: 'agent-teams', feature: 'quality', sessionRef: input.sessionRef }
    try {
      expect(await meter.qualityEvidence.read(input)).toMatchObject({ complete: false, microusd: null })
      const first = await meter.durable.begin({ context, traceId: input.traceId, logicalModel: 'm', actualModel: 'm', deploymentId: 'm', rateIn: 1, rateOut: 2 })
      expect(first.approved).toBe(true)
      await meter.durable.dispatch(first.ledgerRef)
      await meter.durable.observe(first.ledgerRef, { state: 'known', inputTokens: 100, outputTokens: 50 })
      expect(await meter.qualityEvidence.read(input)).toEqual({ complete: true, microusd: 200, refs: [`meter-intent:${first.ledgerRef}`] })
      const pending = await meter.durable.begin({ context, traceId: input.traceId, logicalModel: 'm', actualModel: 'm', deploymentId: 'm' })
      await meter.durable.dispatch(pending.ledgerRef)
      await meter.durable.observe(pending.ledgerRef, { state: 'unknown' })
      expect(await meter.qualityEvidence.read(input)).toMatchObject({ complete: false, microusd: null })
      for (const changed of [{ ...input, realm: 'other' }, { ...input, userId: 'other' }, { ...input, projectId: 'other' }]) await expect(meter.qualityEvidence.read(changed)).rejects.toThrow('identity')
      expect(await meter.qualityEvidence.read({ ...input, sessionRef: 'other' })).toMatchObject({ complete: false, microusd: null, refs: [] })
    } finally { await meter.close() }
  })
})
