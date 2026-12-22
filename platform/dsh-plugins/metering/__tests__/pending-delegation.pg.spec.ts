import { describe, expect, it } from 'vitest'
import { SessionMeterRegistry } from '../../../shared/seam-contracts/meter-attribution.ts'
import { PgMeteringSeam } from '../src/pg-meter.ts'
import { schemaDsn } from './pg-schema.ts'

const base = process.env.METERING_TEST_DSN
const identity = {
  context: { userId:'alice', projectId:'project', agentId:'agent', componentId:'component', feature:'thread' },
  traceId:'trace', budgetScopeRef:'original-budget',
}

describe.skipIf(!base)('durable pending command delegation', () => {
  it('preserves the parent budget, fences the old grant and returns the same pending replacement twice', async () => {
    const meter = new PgMeteringSeam(await schemaDsn(base!, 'thread_pending_grants'))
    try {
      await meter.init()
      await meter.raw('TRUNCATE llm_meter_delegations')
      const parent = new SessionMeterRegistry(meter.delegations)
      const host = new SessionMeterRegistry(meter.delegations)
      const release = parent.bind('parent', identity)
      const ordinary = await parent.delegate('r', 'parent', 'ordinary')
      expect(Object.keys(ordinary!)).toEqual(['id'])
      const initial = await parent.delegatePending('r', 'parent', 'initial')
      const [row] = await meter.raw("SELECT expires_at FROM llm_meter_delegations WHERE child_session='initial'")
      expect(initial.expiresAt).toBe(row.expires_at.toISOString())
      await meter.raw("UPDATE llm_meter_delegations SET expires_at=now()-interval '1 minute' WHERE child_session='initial'")
      await expect(host.adopt(initial, 'r', 'parent', 'initial')).rejects.toThrow('expired')
      const other = new SessionMeterRegistry(meter.delegations)
      other.bind('parent', {...identity, budgetScopeRef:'wrong-budget'})
      await expect(other.delegatePending('r', 'parent', 'other', initial)).rejects.toThrow('replaceable')
      const [a,b] = await Promise.all(['new1','new2'].map(child => parent.delegatePending('r','parent',child,initial)))
      expect(a).toEqual(b)
      expect(a.id).not.toBe(initial.id)
      expect(await meter.raw("SELECT count(*)::int AS count FROM llm_meter_delegations WHERE child_session IN ('initial','new1','new2') AND revoked_at IS NULL"))
        .toEqual([{count:1}])
      const end = await host.adopt(a,'r','parent',a.childSession)
      expect(host.resolve(a.childSession)?.budgetScopeRef).toBe('original-budget')
      await expect(parent.delegatePending('r','parent','third', initial)).rejects.toThrow('consumed')
      await expect(parent.delegatePending('r','parent','fourth', a)).rejects.toThrow('replaceable')
      const pending = await parent.delegatePending('r','parent','another')
      await release()
      await expect(host.capture(a.childSession).assertCurrent()).rejects.toThrow('revoked')
      await expect(parent.delegatePending('r','parent','after', pending)).rejects.toThrow('live parent')
      await end()
    } finally { await meter.close() }
  })

  it('allows only one winner when a receiving host races a manual renewal', async () => {
    const meter = new PgMeteringSeam(await schemaDsn(base!, 'thread_renewal_race'))
    try {
      await meter.init()
      await meter.raw('TRUNCATE llm_meter_delegations')
      const parent = new SessionMeterRegistry(meter.delegations)
      const host = new SessionMeterRegistry(meter.delegations)
      const release = parent.bind('parent', identity)
      for (let i = 0; i < 8; i++) {
        const original = await parent.delegatePending('r', 'parent', 'initial-' + i)
        const results = await Promise.allSettled([
          host.adopt(original,'r','parent',original.childSession),
          parent.delegatePending('r','parent','replacement-' + i,original),
        ])
        expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1)
        if (results[0].status==='fulfilled') await results[0].value()
        else await expect(host.adopt(original,'r','parent',original.childSession)).rejects.toThrow('expired')
      }
      await release()
    } finally { await meter.close() }
  })
})
