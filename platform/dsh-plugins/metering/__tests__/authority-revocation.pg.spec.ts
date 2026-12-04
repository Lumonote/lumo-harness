import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { DurableMeter } from '../src/settlement.ts'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import Metering from '../src/index.ts'
import { PgMeteringSeam } from '../src/pg-meter.ts'
import { schemaDsn } from './pg-schema.ts'
import type { SessionMeterScope } from '../../../shared/seam-contracts/meter-attribution.ts'

const base = process.env.METERING_TEST_DSN

describe.skipIf(!base)('independent budget review', () => {
  it('refuses native fallback after its trusted session binding was revoked', async () => {
    const dsn = await schemaDsn(base!, 'budget_independent_revoke_test')
    const meter = new PgMeteringSeam(dsn), ctx = new Context()
    try {
      await meter.init()
      await meter.raw(`TRUNCATE llm_meter_intents,usage_event_outbox,budget_trees,llm_native_circuits; DROP TABLE IF EXISTS llm_providers;
        CREATE TABLE llm_providers(model TEXT PRIMARY KEY,price_in_per_mtok NUMERIC,price_out_per_mtok NUMERIC,enabled BOOLEAN);
        INSERT INTO llm_providers VALUES('priced-a',3,15,true),('priced-b',7,20,true)`)
      await meter.seedDefaultBudget('user', 'alice', 10000)
      await meter.seedDefaultBudget('project', 'alice-project', 10000)
      await mountAgentLoopTestDependencies(ctx)
      const calls: string[] = []
      let revoke = () => {}
      ctx.llm.registerAdapter(['a','b'], new (class extends LlmAdapter {
        override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          calls.push(options.provider)
          if (options.provider === 'a') { revoke(); throw new Error('provider down after authority revoked') }
          yield { type: 'text-delta', index: 0, text: 'should not be dispatched' }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      })())
      const deployments = [
        { id:'a',provider:'a',model:'native-a',billingModel:'priced-a',tenantAllowlist:['tenant'],capabilities:['chat' as const],enabled:true,healthy:true },
        { id:'b',provider:'b',model:'native-b',billingModel:'priced-b',tenantAllowlist:['tenant'],capabilities:['chat' as const],enabled:true,healthy:true,approvedFallback:true },
      ]
      await ctx.plugin(Metering,{connectionString:dsn,userId:'host',deptId:'d',role:'viewer',projectId:'host-project',agentId:'host',componentId:'c',feature:'test',defaultBudget:10000,ledgerTransport:'rmq',tenantId:'tenant',nativeRoutes:[{provider:'logical',model:'logical-model',deployments}]})
      const scope = ctx.get('meteringScope') as SessionMeterScope
      revoke = scope.bind('revoked-session',{context:{userId:'alice',projectId:'alice-project',agentId:'agent',componentId:'c',feature:'test'},traceId:'review-revoke',modelRoutes:deployments.map(({provider,model,billingModel})=>({provider,model,billingModel}))})
      try { for await (const _chunk of ctx.llm.stream({provider:'logical',model:'logical-model',messages:[],sessionId:SessionId('revoked-session')})) {} } catch {}
      const receipts = await meter.raw('SELECT deployment_id,context FROM llm_meter_intents ORDER BY created_at')
      expect(calls, JSON.stringify(receipts)).toEqual(['a'])
    } finally { await ctx.fiber.dispose(); await meter.close() }
  })
  it.each(['revoke', 'rebind'] as const)('rechecks exact Session authority after admission: %s', async mode => {
    const dsn = await schemaDsn(base!, `budget_admission_${mode}_test`)
    const meter = new PgMeteringSeam(dsn), ctx = new Context()
    try {
      await meter.init()
      await meter.raw(`TRUNCATE llm_meter_intents,usage_event_outbox,budget_trees,llm_native_circuits; DROP TABLE IF EXISTS llm_providers;
        CREATE TABLE llm_providers(model TEXT PRIMARY KEY,price_in_per_mtok NUMERIC,price_out_per_mtok NUMERIC,enabled BOOLEAN);
        INSERT INTO llm_providers VALUES('priced-a',3,15,true),('priced-b',7,20,true)`)
      await meter.seedDefaultBudget('user', 'alice', 10000)
      await meter.seedDefaultBudget('project', 'alice-project', 10000)
      await mountAgentLoopTestDependencies(ctx)
      const calls: string[] = []
      let revoke = () => {}
      ctx.llm.registerAdapter(['a','b'], new (class extends LlmAdapter {
        override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          calls.push(options.provider)
          if (options.provider === 'a') { revoke(); throw new Error('provider down after authority revoked') }
          yield { type: 'text-delta', index: 0, text: 'should not be dispatched' }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      })())
      const deployments = [
        { id:'a',provider:'a',model:'native-a',billingModel:'priced-a',tenantAllowlist:['tenant'],capabilities:['chat' as const],enabled:true,healthy:true },
        { id:'b',provider:'b',model:'native-b',billingModel:'priced-b',tenantAllowlist:['tenant'],capabilities:['chat' as const],enabled:true,healthy:true,approvedFallback:true },
      ]
      await ctx.plugin(Metering,{connectionString:dsn,userId:'host',deptId:'d',role:'viewer',projectId:'host-project',agentId:'host',componentId:'c',feature:'test',defaultBudget:10000,ledgerTransport:'rmq',tenantId:'tenant',nativeRoutes:[{provider:'logical',model:'logical-model',deployments}]})
      const scope = ctx.get('meteringScope') as SessionMeterScope
      revoke = scope.bind('revoked-session',{context:{userId:'alice',projectId:'alice-project',agentId:'agent',componentId:'c',feature:'test'},traceId:'review-revoke',modelRoutes:deployments.map(({provider,model,billingModel})=>({provider,model,billingModel}))})
      const original = DurableMeter.prototype.begin
      const spy = vi.spyOn(DurableMeter.prototype, 'begin').mockImplementation(async function (input) {
        const approval = await original.call(this, input)
        await revoke()
        if (mode === 'rebind') scope.bind('revoked-session', { context: { userId: 'alice', projectId: 'alice-project', agentId: 'agent', componentId: 'c', feature: 'test' }, traceId: 'review-revoke', modelRoutes: deployments.map(({provider,model,billingModel}) => ({provider,model,billingModel})) })
        return approval
      })
      try { for await (const _chunk of ctx.llm.stream({provider:'logical',model:'logical-model',messages:[],sessionId:SessionId('revoked-session')})) {} } catch {} finally { spy.mockRestore() }
      const receipts = await meter.raw('SELECT deployment_id,context FROM llm_meter_intents ORDER BY created_at')
      expect(calls, JSON.stringify(receipts)).toEqual([])
      expect(await meter.raw('SELECT phase FROM llm_meter_intents')).toEqual([{ phase: 'released' }])
    } finally { await ctx.fiber.dispose(); await meter.close() }
  })
})
