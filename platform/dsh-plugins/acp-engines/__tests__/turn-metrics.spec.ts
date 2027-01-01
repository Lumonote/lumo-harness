import { describe, expect, it } from 'vitest'
import { bridgeCodexToAcp } from '../src/codex-bridge.ts'
import { JsonRpcConnection, memoryTransportPair } from '../src/jsonrpc.ts'
import { CodexTurnMeter, readTurnMetrics, TurnMeter } from '../src/turn-metrics.ts'

describe('turn-only observations', () => {
  it('distinguishes zero usage and USD from missing, invalid or session-level data', () => {
    for (const amount of ['0', false, -0.1, Infinity, NaN, null, Number.MAX_VALUE]) {
      expect(new TurnMeter().finish({ 'lumo.dev/turn-cost': { currency: 'USD', amount } })).toEqual({})
    }
    expect(new TurnMeter().finish({ costUsd: 1, cost: { currency: 'USD', amount: 0.05 } })).toEqual({})
    const meter = new TurnMeter()
    meter.observe({ usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } })
    expect(meter.finish({ 'lumo.dev/turn-cost': { amount: 0, currency: 'USD' } })).toEqual({
      totalTokens: 0, inputTokens: 0, outputTokens: 0, costUsd: 0,
    })
  })
  it('never fills missing breakdowns with zero or infers a route across unknown models', () => {
    const meter = new TurnMeter('selected')
    meter.observe({ model: 'reported', usage: { totalTokens: 20, inputTokens: 16, outputTokens: 4 } })
    meter.observe({ usage: { totalTokens: 5, inputTokens: 4 } })
    expect(meter.finish()).toEqual({ totalTokens: 25, inputTokens: 20 })
    const changed = new TurnMeter('first')
    changed.changedModel('second')
    expect(changed.finish()).toEqual({})
    const selected = new TurnMeter('first')
    selected.observe({ usage: { totalTokens: 5 } })
    expect(selected.finish()).toEqual({ totalTokens: 5, modelId: 'first', modelSource: 'session' })
    expect(selected.finish({ 'lumo.dev/model-rerouted': true })).toEqual({ totalTokens: 5 })
  })
  it('suppresses ambiguous sums on invalid or overflowing input, leaving a separate valid cost receipt available', () => {
    for (const usage of [
      { totalTokens: Number.MAX_SAFE_INTEGER }, { totalTokens: 1.5 }, { totalTokens: -1 }, { totalTokens: 1, outputTokens: 2 },
      { totalTokens: 2, inputTokens: 1, outputTokens: 3 }, null, { inputTokens: 15 }, { totalTokens: '40' },
    ]) {
      const meter = new TurnMeter()
      meter.observe({ usage: { totalTokens: 1 } })
      meter.observe({ usage })
      expect(meter.finish({ 'lumo.dev/turn-cost': { currency: 'USD', amount: 0.01 } })).toEqual({ costUsd: 0.01 })
    }
    expect(readTurnMetrics({ modelId: 'fake\nmodel', modelSource: 'usage', totalTokens: 1, inputTokens: 2, costUsd: -1 })).toEqual({})
  })
})

describe('Codex per-call usage through ACP', () => {
  it('does not rewind a thread on an out-of-order notification or bill the duplicate next turn', () => {
    const sample = (totalTokens: number) => ({ total: { totalTokens }, last: { totalTokens: 5, inputTokens: 3, outputTokens: 2 } })
    const first = new CodexTurnMeter(10)
    first.observe(sample(15))
    first.observe(sample(10))
    expect(first.usage()).toBeUndefined()
    expect(first.watermark).toBe(15)
    const second = new CodexTurnMeter(first.watermark)
    second.observe(sample(15))
    expect(second.usage()).toBeUndefined()
    second.observe(sample(20))
    expect(second.usage()).toEqual({ totalTokens: 5, inputTokens: 3, outputTokens: 2 })
  })
  it.each([true, false])('accepts only acknowledged turns and deduplicates repeated totals (opt-in %s)', async enabled => {
    const [client, server] = memoryTransportPair()
    const peer = new JsonRpcConnection(server)
    const acp = new JsonRpcConnection(bridgeCodexToAcp(client))
    try {
      const events: unknown[] = []
      acp.onNotification('session/update', p => events.push(p))
      peer.onRequest('initialize', () => ({}))
      peer.onRequest('thread/start', () => ({ thread: { id: 'thread' } }))
      peer.onRequest('thread/resume', () => ({}))
      peer.onRequest('model/list', () => ({ data: [] }))
      await acp.request('initialize', { clientCapabilities: { session: enabled ? { tokenUsage: {} } : {} } })
      await acp.request('session/new', { cwd: '/work' })
      const observe = (turnId: string, total: number, last: number) => peer.notify('thread/tokenUsage/updated', {
        threadId: 'thread', turnId, tokenUsage: { total: { totalTokens: total }, last: { totalTokens: last, inputTokens: last - 1, outputTokens: 1 } },
      })
      let round = 0
      peer.onRequest('turn/start', () => {
        const id = 'turn' + ++round
        observe('wrong', 5000, 5000)
        if (round === 1) {
          observe(id, 9, 9)
          observe(id, 9, 9)
          observe(id, 15, 6)
        } else if (round === 2) {
          observe(id, 15, 6)
          observe(id, 28, 13)
          peer.notify('model/rerouted', { threadId: 'thread', turnId: id, fromModel: 'base', toModel: 'other' })
        } else if (round === 3) {
          observe(id, 28, 13)
        } else if (round === 4) {
          observe(id, 34, 6)
        } else {
          observe(id, 50, 5) // missing intermediate call, the partial turn cannot be totaled
        }
        peer.notify('turn/completed', { threadId: 'thread', turn: { id, status: 'completed' } })
        observe(id, 999, 999)
        return { turn: { id } }
      })
      const prompt = () => acp.request('session/prompt', { sessionId: 'thread', prompt: [{ type: 'text', text: 'work' }] })
      await prompt()
      expect(await prompt()).toEqual({ stopReason: 'end_turn', ...(enabled ? { _meta: { 'lumo.dev/model-rerouted': true } } : {}) })
      await acp.request('session/load', { sessionId: 'thread', cwd: '/work' })
      await prompt()
      await prompt()
      await prompt()
      expect(events).toEqual(enabled ? [
        { sessionId: 'thread', update: { sessionUpdate: 'token_usage', usage: { totalTokens: 15, inputTokens: 13, outputTokens: 2 } } },
        { sessionId: 'thread', update: { sessionUpdate: 'token_usage', usage: { totalTokens: 13, inputTokens: 12, outputTokens: 1 } } },
        { sessionId: 'thread', update: { sessionUpdate: 'token_usage', usage: { totalTokens: 6, inputTokens: 5, outputTokens: 1 } } },
      ] : [])
    } finally { acp.close(); peer.close() }
  })
})
