import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import Metering from '../src/index.ts'
import { PgMeteringSeam } from '../src/pg-meter.ts'
import { schemaDsn } from './pg-schema.ts'
import type { SessionMeterScope } from '../../../shared/seam-contracts/meter-attribution.ts'
const base = process.env.METERING_TEST_DSN

describe.skipIf(!base)('actual durable llm/stream', () => {
  it('keeps missing/interrupted usage pending, settles known zero, and records intent before dispatch', async () => {
    const dsn = await schemaDsn(base!, 'durable_stream_test'), meter = new PgMeteringSeam(dsn), ctx = new Context()
    try {
      await meter.init()
      await meter.raw(`TRUNCATE llm_meter_intents,usage_event_outbox,budget_trees; DROP TABLE IF EXISTS llm_providers;
        CREATE TABLE llm_providers(model TEXT PRIMARY KEY,price_in_per_mtok NUMERIC,price_out_per_mtok NUMERIC,enabled BOOLEAN);
        INSERT INTO llm_providers VALUES('priced',3,15,true)`)
      await mountAgentLoopTestDependencies(ctx)
      ctx.llm.registerAdapter(['provider'], new (class extends LlmAdapter {
        override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          const intents = await meter.raw("SELECT phase FROM llm_meter_intents WHERE context->>'sessionRef'=$1", [options.sessionId])
          expect(intents).toEqual([{ phase: 'dispatched' }])
          if (options.sessionId === 'zero') yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
          if (options.sessionId === 'interrupted') {
            yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 3 } }
            throw new Error('upstream interrupted')
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      })())
      await ctx.plugin(Metering, { connectionString: dsn, userId: 'u', deptId: 'd', role: 'viewer', projectId: 'p', agentId: 'a', componentId: 'c', feature: 'test', defaultBudget: 10000, ledgerTransport: 'rmq' })
      const scope = ctx.get('meteringScope') as SessionMeterScope
      for (const session of ['missing', 'zero', 'interrupted', 'cancelled']) {
        scope.bind(session, { context: { userId: 'u', projectId: 'p', agentId: 'a', componentId: 'c', feature: 'test' }, traceId: session, modelRoutes: [{ provider: 'provider', model: 'native', billingModel: 'priced' }] })
        for await (const _chunk of ctx.llm.stream({ provider: 'provider', model: 'native', messages: [], sessionId: SessionId(session), ...(session === 'cancelled' ? { signal: AbortSignal.abort() } : {}) })) {}
      }
      const intents = await meter.raw('SELECT trace_id,phase,usage_state FROM llm_meter_intents ORDER BY trace_id')
      expect(intents).toEqual([{ trace_id: 'cancelled', phase: 'released', usage_state: 'unknown' }, { trace_id: 'interrupted', phase: 'pending', usage_state: 'estimated' }, { trace_id: 'missing', phase: 'pending', usage_state: 'unknown' }, { trace_id: 'zero', phase: 'settled', usage_state: 'known' }])
      expect(await meter.raw('SELECT payload FROM usage_event_outbox')).toHaveLength(1)
      expect((await meter.raw('SELECT payload FROM usage_event_outbox'))[0]!.payload.costUsd).toBe(0)
    } finally { await ctx.fiber.dispose(); await meter.close() }
  })

  it('routes only approved native deployments and never switches after output', async () => {
    const dsn = await schemaDsn(base!, 'native_routing_stream_test'), meter = new PgMeteringSeam(dsn), ctx = new Context()
    try {
      await meter.init()
      await meter.raw(`TRUNCATE llm_meter_intents,usage_event_outbox,budget_trees,llm_native_circuits; DROP TABLE IF EXISTS llm_providers;
        CREATE TABLE llm_providers(model TEXT PRIMARY KEY,price_in_per_mtok NUMERIC,price_out_per_mtok NUMERIC,enabled BOOLEAN);
        INSERT INTO llm_providers VALUES('priced-a',3,15,true),('priced-b',7,20,true)`)
      await mountAgentLoopTestDependencies(ctx)
      const calls: string[] = []
      ctx.llm.registerAdapter(['a', 'b'], new (class extends LlmAdapter {
        override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          calls.push(options.provider)
          if (options.provider === 'a') {
            if (options.sessionId === 'started') yield { type: 'text-delta', index: 0, text: 'partial' }
            throw new Error('provider down')
          }
          yield { type: 'text-delta', index: 0, text: 'fallback' }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      })())
      const deployments = [
        { id: 'a', provider: 'a', model: 'native-a', billingModel: 'priced-a', tenantAllowlist: ['tenant'], capabilities: ['chat' as const], enabled: true, healthy: true },
        { id: 'b', provider: 'b', model: 'native-b', billingModel: 'priced-b', tenantAllowlist: ['tenant'], capabilities: ['chat' as const], enabled: true, healthy: true, approvedFallback: true },
      ]
      await ctx.plugin(Metering, { connectionString: dsn, userId: 'u', deptId: 'd', role: 'viewer', projectId: 'p', agentId: 'a', componentId: 'c', feature: 'test', defaultBudget: 10000, ledgerTransport: 'rmq', tenantId: 'tenant', nativeRoutes: [{ provider: 'logical', model: 'logical-model', deployments }] })
      const scope = ctx.get('meteringScope') as SessionMeterScope
      for (const session of ['fallback', 'started']) {
        scope.bind(session, { context: { userId: 'u', projectId: 'p', agentId: 'a', componentId: 'c', feature: 'test' }, traceId: session, modelRoutes: deployments.map(({ provider, model, billingModel }) => ({ provider, model, billingModel })) })
        for await (const _chunk of ctx.llm.stream({ provider: 'logical', model: 'logical-model', messages: [], sessionId: SessionId(session) })) {}
      }
      expect(calls).toEqual(['a', 'b', 'a'])
      const events = await meter.raw('SELECT payload FROM usage_event_outbox')
      expect(events).toHaveLength(1)
      expect(events[0]!.payload).toMatchObject({ model: 'native-b', logicalModel: 'logical-model', deploymentId: 'b', costUsd: 0.00011 })
      expect(await meter.raw("SELECT id FROM llm_meter_intents WHERE phase='pending'")).toHaveLength(2)
    } finally { await ctx.fiber.dispose(); await meter.close() }
  })
})

describe.skipIf(!base)('native price and measured latency policies', () => {
  it('chooses from approved candidates using current prices and recorded latency', async () => {
    const dsn = await schemaDsn(base!, 'native_policy_test'), meter = new PgMeteringSeam(dsn), ctx = new Context()
    try {
      await meter.init()
      await meter.raw(`TRUNCATE llm_meter_intents,usage_event_outbox,budget_trees,llm_native_circuits; DROP TABLE IF EXISTS llm_providers; CREATE TABLE llm_providers(model TEXT PRIMARY KEY,price_in_per_mtok NUMERIC,price_out_per_mtok NUMERIC,enabled BOOLEAN);
        INSERT INTO llm_providers VALUES('price-a',30,30,true),('price-b',10,10,true),('cheap-denied',0,0,true)`)
      await mountAgentLoopTestDependencies(ctx)
      const calls: string[] = []
      ctx.llm.registerAdapter(['a','b','unapproved','foreign','incapable','not-in-session'], new (class extends LlmAdapter {
        override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          calls.push(options.provider)
          yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      })())
      const route = { provider: 'logical', model: 'logical', policy: 'price' as 'price' | 'latency' | 'balanced' | 'quality', deployments: [
        { id: 'a', provider: 'a', model: 'a', billingModel: 'price-a', tenantAllowlist: ['tenant'], capabilities: ['chat' as const], enabled: true, healthy: true },
        { id: 'b', provider: 'b', model: 'b', billingModel: 'price-b', tenantAllowlist: ['tenant'], capabilities: ['chat' as const], enabled: true, healthy: true, approvedFallback: true },
        ...['unapproved','foreign','incapable','not-in-session'].map(id => ({ id, provider: id, model: id, billingModel: 'cheap-denied', tenantAllowlist: [id === 'foreign' ? 'foreign' : 'tenant'], capabilities: id === 'incapable' ? [] : ['chat' as const], enabled: true, healthy: true, approvedFallback: id !== 'unapproved' })),
      ] }
      await ctx.plugin(Metering, { connectionString: dsn, userId: 'u', projectId: 'p', deptId: 'd', role: 'viewer', agentId: 'a', componentId: 'c', feature: 'test', defaultBudget: 10000, ledgerTransport: 'rmq', tenantId: 'tenant', nativeRoutes: [route] })
      const scope = ctx.get('meteringScope') as SessionMeterScope
      scope.bind('policy', { context: { userId: 'u', projectId: 'p', agentId: 'a', componentId: 'c', feature: 'test' }, traceId: 'policy', modelRoutes: route.deployments.filter(d => d.id !== 'not-in-session').map(({ provider, model, billingModel }) => ({ provider, model, billingModel })) })
      const consume = async (maxTokens?: number) => { for await (const _ of ctx.llm.stream({ provider: 'logical', model: 'logical', sessionId: SessionId('policy'), messages: [], maxTokens })) {} }
      await consume()
      expect(calls).toEqual(['b'])
      expect(await meter.nativeLatency('tenant:b')).toBeGreaterThan(0)
      await meter.nativeOutcome('tenant:a', false, 1)
      await meter.raw("UPDATE llm_native_circuits SET latency_ms=100 WHERE id='tenant:b'")
      route.policy = 'latency'
      await consume()
      expect(calls).toEqual(['b','a'])
      await meter.raw("UPDATE llm_native_circuits SET outcome_successes=95,outcome_failures=5,latency_ms=9000 WHERE id='tenant:a'; UPDATE llm_native_circuits SET outcome_successes=90,outcome_failures=10,latency_ms=200 WHERE id='tenant:b'")
      route.policy = 'quality'
      await consume()
      expect(await meter.nativeStats('tenant:a')).toMatchObject({ successes: 96, failures: 5 })
      route.policy = 'balanced'
      await consume()
      route.policy = 'price'
      await meter.raw("UPDATE llm_providers SET price_in_per_mtok=1,price_out_per_mtok=10 WHERE model='price-a'; UPDATE llm_providers SET price_in_per_mtok=11,price_out_per_mtok=1 WHERE model='price-b'")
      await consume(1)
      await consume(1024)
      await meter.raw("UPDATE llm_providers SET enabled=false WHERE model='price-b'")
      await consume(1024)
      expect(calls.slice(2)).toEqual(['a','b','a','b','a'])
      expect(await meter.nativeStats('other:a')).toMatchObject({ successes: 0, failures: 0 })
    } finally { await ctx.fiber.dispose(); await meter.close() }
  })
})
