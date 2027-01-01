import { expect, it } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { nativeScore, routeNative, type NativeDeployment } from '../src/native-routing.ts'

it('uses the gateway completion prior and a neutral speed for cold deployments', () => {
  const stats = { successes: 0, failures: 0, latencyMs: Infinity }
  expect(nativeScore('balanced', 5, stats)).toBeCloseTo(-0.65)
  expect(nativeScore('quality', 5, stats)).toBeCloseTo(-0.8)
})

it('does not count aborted or truncated streams as success or switch after output', async () => {
  const deployments: NativeDeployment[] = ['a','b'].map(id => ({ id, provider:id, model:id, billingModel:id,
    tenantAllowlist:['tenant'], capabilities:['chat'], enabled:true, healthy:true, approvedFallback:true }))
  const states: boolean[] = [], calls: string[] = []
  async function consume(chunks: StreamChunk[], signal?: AbortSignal) {
    const opts = { provider:'logical', model:'m', messages:[], signal }
    for await (const _ of routeNative(opts, { ...opts, deployments }, 'tenant', deployments, async () => true,
      async (_, failed) => { states.push(failed) }, async function* (_, d) { calls.push(d.id); yield* chunks })) {}
  }
  await consume([], AbortSignal.abort())
  await consume([{ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'cancelled' } } }])
  await consume([{ type:'text-delta', index:0, text:'partial' }])
  await consume([{ type:'finish',reason:{ kind:'stop' } }])
  expect(calls).toEqual(['a','a','a'])
  expect(states).toEqual([true,false])
})
