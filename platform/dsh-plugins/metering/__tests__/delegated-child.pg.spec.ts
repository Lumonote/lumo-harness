import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import Metering from '../src/index.ts'
import { PgMeteringSeam } from '../src/pg-meter.ts'
import { schemaDsn } from './pg-schema.ts'
import { SessionMeterRegistry, type SessionMeterScope } from '../../../shared/seam-contracts/meter-attribution.ts'
import { runChild } from '../../subagent-host/src/run.ts'
import type { ChildResultBody, StartChildRequest } from '../../../shared/seam-contracts/subagent-host.ts'

const base = process.env.METERING_TEST_DSN
const identity = { context: { userId: 'alice', projectId: 'project', agentId: 'a', componentId: 'c', feature: 'governed' }, traceId: 'parent-trace', modelRoutes: [{ provider: 'mock', model: 'mock', billingModel: 'mock' }] }
describe.skipIf(!base)('trusted remote child budget inheritance', () => {
  it('runs the actual child Agent under parent identity and exhausts one shared task cap', async () => {
    const dsn = await schemaDsn(base!, 'meter_child_pool'), meter = new PgMeteringSeam(dsn), ctx = new Context()
    try {
      await meter.init()
      await meter.raw(`TRUNCATE llm_meter_delegations,llm_meter_intents,usage_event_outbox,budget_scope_caps,budget_trees; DROP TABLE IF EXISTS llm_providers; CREATE TABLE llm_providers(model TEXT PRIMARY KEY,price_in_per_mtok NUMERIC,price_out_per_mtok NUMERIC,enabled BOOLEAN);
        INSERT INTO llm_providers VALUES('mock',100,100,true)`)
      await meter.setBudget('user', 'alice', 100000)
      await meter.setBudget('project', 'project', 100000)
      await meter.setCap('governed-run', 'parent', 1)
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(AgentLoop, { agents: [] })
      const calls: string[] = []
      const errors: unknown[][] = []
      vi.spyOn(ctx.logger, 'error').mockImplementation((...args) => { errors.push(args) })
      ctx.llm.registerAdapter(['mock'], new (class extends LlmAdapter {
        override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          calls.push(String(options.sessionId))
          yield { type: 'text-delta', index: 0, text: 'complete' }
          yield { type: 'usage', usage: { inputTokens: 40, outputTokens: 10 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      })())
      await ctx.plugin(Metering, { connectionString: dsn, userId: 'host', projectId: 'host-project', deptId: 'dept', role: 'viewer', agentId: 'host', componentId: 'host', feature: 'default', defaultBudget: 100000, ledgerTransport: 'rmq' })
      const parent = new SessionMeterRegistry(meter.delegations)
      const releaseParent = parent.bind('parent', identity)
      // Parent process and child process intentionally use separate registries.
      const grant = (await parent.delegate('realm', 'parent', 'child'))!
      const req: StartChildRequest = { childId: 'child', realm: 'realm', meteringDelegation: grant,
        parent: { sessionId: 'parent', delegationDepth: 0, provider: 'mock', model: 'mock', maxTokens: 100 },
        prompt: [{ type: 'text', text: 'work' }], descriptor: { version: 2, mode: 'one-shot', provider: 'spawn' }, callbackUrl: 'http://unused.invalid' }
      const results: ChildResultBody[] = []
      await runChild(ctx, req, new Map(), async (_req, body) => { results.push(body) })
      expect(results[0], JSON.stringify(errors)).toMatchObject({ ok: true, stopReason: 'completed' })
      expect(calls).toEqual(['child'])
      expect(await meter.spentCents('governed-run', 'parent')).toBe(0.5)
      const scope = ctx.get('meteringScope') as SessionMeterScope
      expect(scope.resolve('child')).toBeUndefined()
      scope.bind('parent', identity)
      for await (const _ of ctx.llm.stream({ provider: 'mock', model: 'mock', sessionId: SessionId('parent'), messages: [] })) {}
      expect(await meter.spentCents('governed-run', 'parent')).toBe(1)
      const deniedGrant = (await parent.delegate('realm', 'parent', 'child-denied'))!
      await runChild(ctx, { ...req, childId: 'child-denied', meteringDelegation: deniedGrant }, new Map(), async (_req, body) => { results.push(body) })
      expect(calls).toEqual(['child', 'parent'])
      expect(results[1]?.stopReason).not.toBe('completed')
      const events = await meter.raw('SELECT payload FROM usage_event_outbox ORDER BY seq')
      expect(events.map(row => row.payload.context.userId)).toEqual(['alice', 'alice'])
      expect(events.map(row => row.payload.context.budgetScopeRef)).toEqual(['parent', 'parent'])
      await expect(meter.delegations.adopt(grant, 'realm', 'parent', 'child')).rejects.toThrow()
      await releaseParent()
    } finally { await ctx.fiber.dispose(); await meter.close() }
  })

  it('rejects realm/child substitutions and cascades parent revocation to grandchildren', async () => {
    const dsn = await schemaDsn(base!, 'meter_child_authority'), meter = new PgMeteringSeam(dsn)
    try {
      await meter.init()
      await meter.raw('TRUNCATE llm_meter_delegations')
      const parent = new SessionMeterRegistry(meter.delegations), remote = new SessionMeterRegistry(meter.delegations), grandchild = new SessionMeterRegistry(meter.delegations)
      const revoke = parent.bind('root', identity)
      const ref = (await parent.delegate('realm', 'root', 'child'))!
      await expect(remote.adopt(ref, 'other', 'root', 'child')).rejects.toThrow()
      await expect(remote.adopt(ref, 'realm', 'root', 'another')).rejects.toThrow()
      await remote.adopt(ref, 'realm', 'root', 'child')
      const grand = (await remote.delegate('realm', 'child', 'grand'))!
      await grandchild.adopt(grand, 'realm', 'child', 'grand')
      expect(grandchild.resolve('grand')?.budgetScopeRef).toBe('root')
      const captured = grandchild.capture('grand')
      await captured.assertCurrent()
      await revoke()
      await expect(captured.assertCurrent()).rejects.toThrow('revoked')
    } finally { await meter.close() }
  })
})
