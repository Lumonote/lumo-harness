import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import Metering from '../src/index.ts'
import { PgMeteringSeam } from '../src/pg-meter.ts'
import { schemaDsn } from './pg-schema.ts'

const base = process.env.METERING_TEST_DSN
const context = { userId: 'u', deptId: 'd', role: 'viewer', projectId: 'p', agentId: 'a', componentId: 'c', feature: 'test', sessionRef: 'run' }
describe.skipIf(!base)('known token budgets with unknown monetary price', () => {
  it('allows the initial preflight overshoot then rejects native calls, and prices pending usage without double debit', async () => {
    const dsn = await schemaDsn(base!, 'unpriced_native_tokens'), meter = new PgMeteringSeam(dsn), ctx = new Context()
    let dispatches = 0
    try {
      await meter.init()
      await meter.raw('TRUNCATE llm_meter_intents,usage_event_outbox,budget_trees; DROP TABLE IF EXISTS llm_providers')
      await mountAgentLoopTestDependencies(ctx)
      ctx.llm.registerAdapter(['provider'], new (class extends LlmAdapter {
        override async *stream(): AsyncIterable<StreamChunk> {
          dispatches++
          yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 3 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      })())
      await ctx.plugin(Metering, { ...context, connectionString: dsn, defaultBudget: 10, ledgerTransport: 'rmq' })
      const consume = async () => { for await (const _ of ctx.llm.stream({ provider: 'provider', model: 'unpriced', messages: [], sessionId: SessionId('run') })) {} }
      await consume()
      await expect(consume()).rejects.toThrow('denied-user-budget')
      await expect(consume()).rejects.toThrow('denied-user-budget')
      expect(dispatches).toBe(1)
      expect(await meter.balance({ kind: 'user', id: 'u' })).toBe(-13)
      expect(await meter.balance({ kind: 'project', id: 'p' })).toBe(-13)
      const rows = await meter.raw('SELECT id,phase,usage_state,accounted_tokens FROM llm_meter_intents')
      expect(rows).toMatchObject([{ phase: 'pending', usage_state: 'known', accounted_tokens: '23' }])
      expect(await meter.raw('SELECT * FROM usage_event_outbox')).toEqual([])
      await meter.durable.retry()
      const usage = { state: 'known' as const, inputTokens: 20, outputTokens: 3, rateIn: 100, rateOut: 200 }
      await Promise.all([meter.durable.settle(rows[0]!.id, usage, 'admin', 'invoice'), meter.durable.settle(rows[0]!.id, usage, 'admin', 'invoice')])
      expect(await meter.balance({ kind: 'user', id: 'u' })).toBe(-13)
      expect(await meter.balance({ kind: 'project', id: 'p' })).toBe(-13)
      expect(await meter.raw('SELECT payload FROM usage_event_outbox')).toMatchObject([{ payload: { tokens: 23, costUsd: 0.0026 } }])
    } finally { await ctx.fiber.dispose(); await meter.close() }
  })

  it.each([true, false])('compatibility commit debits known total once before price is available (split: %s)', async split => {
    const dsn = await schemaDsn(base!, 'unpriced_compat_tokens'), meter = new PgMeteringSeam(dsn)
    try {
      await meter.init()
      await meter.raw('TRUNCATE llm_meter_intents,usage_event_outbox,budget_trees; DROP TABLE IF EXISTS llm_providers')
      await meter.setBudget('user', 'u', 10); await meter.setBudget('project', 'p', 10)
      await meter.commit({ context, tokens: 23, ...(split ? { inputTokens: 20, outputTokens: 3 } : {}), model: 'unpriced', costType: 'llm' })
      expect(await meter.balance({ kind: 'user', id: 'u' })).toBe(-13)
      const rows = await meter.raw('SELECT id,accounted_tokens FROM llm_meter_intents')
      expect(rows[0]?.accounted_tokens).toBe('23')
      await meter.durable.settle(rows[0]!.id, { state: 'known', inputTokens: 20, outputTokens: 3, rateIn: 100, rateOut: 200 }, 'admin', 'invoice')
      expect(await meter.balance({ kind: 'project', id: 'p' })).toBe(-13)
      expect(await meter.raw('SELECT event_key FROM usage_event_outbox')).toHaveLength(1)
    } finally { await meter.close() }
  })
})
