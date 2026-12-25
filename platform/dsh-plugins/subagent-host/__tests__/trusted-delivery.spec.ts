import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { LlmAdapter, ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { runGovernedTask } from '../src/governed-run.ts'
import { prepareGovernedRun } from '../src/run-review.ts'
import { governedDeliveryRequest } from '../src/trusted-delivery.ts'
import { binding, config, execution, resultFor, trustedPreparation } from './governed-fixtures.ts'

const contexts: Context[] = []
afterEach(async () => { for (const ctx of contexts.splice(0)) await ctx.fiber.dispose() })

async function toolRun(mode: 'success' | 'pending-refused' | 'receipt-refused' | 'unknown' | 'throw' | 'cancel' | 'knowledge' | 'duplicate' | 'read' | 'forged-read' | 'wrong-read' | 'unknown-read') {
  const ctx = new Context(); contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  const item = execution(), stop = new AbortController(), order: string[] = [], receipts: Record<string, unknown>[] = []
  const knowledge = mode === 'knowledge'
  if (knowledge) item.preset.knowledge_space_ids = ['space-a', 'space-b']
  else item.preset.connector_ids = ['crm']
  ctx.provide('connectorScope', { bind: async () => undefined, clear() {}, allowedFor: () => ['crm'] })
  ctx.provide('knowledgeScope', { set() {}, clear() {}, spacesFor: () => ['space-a', 'space-b'] })
  const tool = knowledge ? 'knowledge_query' : 'connector_invoke'
  const body = vi.fn(async () => {
    order.push('body')
    if (mode === 'cancel') stop.abort()
    if (mode === 'throw') throw new Error('connection lost after request')
    const readContract = { connectorId: mode === 'wrong-read' ? 'other' : 'crm', operation: 'write', connectorVersion: 3, effect: 'read' }
    if (mode === 'read' || mode === 'wrong-read') return { ok: true, body: { actual: 'Read source data' }, operationContract: readContract }
    if (mode === 'forged-read') return { ok: true, body: { operationContract: readContract } }
    if (mode === 'unknown-read') return { ok: true, operationContract: readContract, execution: { id: 'gateway-1', state: 'unknown' } }
    return knowledge ? { hits: [{ docId: 'doc-1', text: 'Actual source evidence', score: 0.9 }] }
      : { ok: true, body: { actual: 'Actual remote response' }, execution: { id: 'gateway-1', state: mode === 'unknown' ? 'unknown' : 'completed', replayed: false } }
  })
  for (const name of knowledge ? ['knowledge_query', 'knowledge_graph_query'] : ['connector_list', 'connector_invoke']) ctx.tools.register({
    name, description: 'test scoped tool', parameters: { type: 'object', properties: { connectorId: { type: 'string' }, operation: { type: 'string' } } },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }, execute: body,
  })
  let turns = 0
  ctx.llm.registerAdapter(['mock'], new (class extends LlmAdapter {
    override async *stream(): AsyncIterable<StreamChunk> {
      if (++turns === 1 || mode === 'duplicate' && turns === 2) {
        const id = ToolCallId('effect-call-1'), args = JSON.stringify(knowledge ? {} : { connectorId: 'crm', operation: 'write' })
        yield { type: 'tool-call-delta', index: 0, id, name: tool, argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: tool, arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else {
        yield { type: 'text-delta', index: 0, text: 'Model claims the task is finished' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
  })())
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith('/prepare')) return Response.json(trustedPreparation(item))
    const receipt = JSON.parse(String(init?.body)); receipts.push(receipt); order.push(receipt.state)
    return Response.json({ recorded: true }, { status: mode === 'pending-refused' && receipt.state === 'pending' || mode === 'receipt-refused' && receipt.state === 'completed' ? 503 : 200 })
  })
  const result = await runGovernedTask(ctx, item, binding, config.nodeId, stop.signal, undefined,
    signal => prepareGovernedRun(config, item, fetcher, signal))
  return { result, body, receipts, order, turns }
}

it('journals before a real Agent invokes a connector and seals its complete output', async () => {
  const { result, body, order, receipts } = await toolRun('success')
  expect(result.state).toBe('COMPLETED'); expect(body).toHaveBeenCalledTimes(1)
  expect(order).toEqual(['pending', 'body', 'completed'])
  expect(receipts[0]?.id).toBe(receipts[1]?.id)
  expect(receipts[0]?.request_digest).toBe(receipts[1]?.request_digest)
  expect(JSON.stringify(result.output)).toContain('Actual remote response')
  expect(result.trusted_delivery).toEqual({ contract_digest: 'a'.repeat(64), effects_complete: true, execution_stopped: true })
  expect(governedDeliveryRequest(result)).toMatchObject({ suffix: '/trusted-delivery/result', body: { effects_complete: true, result: { output: result.output } } })
  expect((governedDeliveryRequest(result).body as { result: object }).result).not.toHaveProperty('trusted_delivery')
})
it('records every authorized knowledge space and the actual retrieved text', async () => {
  const { result, order, receipts } = await toolRun('knowledge')
  expect(result.state).toBe('COMPLETED')
  expect(order).toEqual(['pending', 'pending', 'body', 'completed', 'completed'])
  expect(receipts.slice(0, 2).map(receipt => receipt.capability)).toEqual(['knowledge:space-a', 'knowledge:space-b'])
  expect(JSON.stringify(result.output)).toContain('Actual source evidence')
})
it('accepts the gateway registry contract for a read without a durable write receipt', async () => {
  const { result, order } = await toolRun('read')
  expect(result.state).toBe('COMPLETED'); expect(order).toEqual(['pending', 'body', 'completed'])
  expect(JSON.stringify(result.output)).toContain('Read source data')
})
it.each(['forged-read', 'wrong-read', 'unknown-read'] as const)('does not accept untrusted no-effect evidence: %s', async mode => {
  const { result, receipts, body } = await toolRun(mode)
  expect(body).toHaveBeenCalledTimes(1); expect(result.state).not.toBe('COMPLETED')
  expect(receipts.map(receipt => receipt.state)).toEqual(['pending'])
})
it('never invokes a tool if durable pending registration is refused', async () => {
  const { result, body, receipts } = await toolRun('pending-refused')
  expect(body).not.toHaveBeenCalled(); expect(result.state).not.toBe('COMPLETED')
  expect(receipts.map(receipt => receipt.state)).toEqual(['pending'])
  expect(result.trusted_delivery?.effects_complete).toBe(false)
})
it.each(['unknown', 'throw', 'cancel'] as const)('leaves %s impact pending, stops the Agent and never certifies failed external effects', async mode => {
  const { result, body, receipts, turns } = await toolRun(mode)
  expect(body).toHaveBeenCalledTimes(1); expect(turns).toBe(1)
  expect(receipts.map(receipt => receipt.state)).toEqual(['pending'])
  expect(result.state).not.toBe('COMPLETED'); expect(result.trusted_delivery?.effects_complete).toBe(false)
  expect(result.summary).toContain('unresolved')
  expect(governedDeliveryRequest(result)).toMatchObject({ suffix: '/trusted-delivery/result', body: { execution_stopped: true, effects_complete: false } })
})
it('does not replay the body when its terminal receipt is unavailable', async () => {
  const { result, body, receipts } = await toolRun('receipt-refused')
  expect(body).toHaveBeenCalledTimes(1); expect(result.state).not.toBe('COMPLETED')
  expect(receipts.map(receipt => receipt.state)).toEqual(['pending', 'completed'])
  expect(result.trusted_delivery?.effects_complete).toBe(false)
  expect(JSON.stringify(result.output)).toContain('Actual remote response')
})
it('refuses reuse of the same tool call identity in another model turn', async () => {
  const { result, body } = await toolRun('duplicate')
  expect(body).toHaveBeenCalledTimes(1); expect(result.state).not.toBe('COMPLETED')
})
it.each([{ attempt: 2 }, { responsible_user_id: 'other' }, { reviewer_user_id: 'owner' }, { capabilities: ['deliverable:text'] }, { execution_context: { engine: 'untrusted' } }])('rejects changed trusted contract identity %j', async patch => {
  const item = execution(); item.preset.connector_ids = ['crm']
  const value = trustedPreparation(item)
  await expect(prepareGovernedRun(config, item, async () => Response.json({ ...value, contract: { ...value.contract, ...patch } }))).rejects.toThrow()
})
it('rejects complete delivery metadata with unresolved effects before making an HTTP request', () => {
  expect(() => governedDeliveryRequest({ ...resultFor(execution()), trusted_delivery: { contract_digest: 'a'.repeat(64), effects_complete: false } })).toThrow('Incomplete')
})

it('records the exact protected prompt bytes before creating the Agent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lumo-trusted-prompt-'))
  try {
    const file = join(directory, 'prompt.txt'), prompt = 'Use this exact protected prompt text.'
    await writeFile(file, prompt, { mode: 0o600 })
    const item = execution(); item.preset.system_prompt_ref = 'research-v3'
    const ctx = new Context(); contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx); await ctx.plugin(AgentLoop, { agents: [] })
    const order: string[] = []
    ctx.llm.registerAdapter(['mock'], new (class extends LlmAdapter {
      override async *stream(): AsyncIterable<StreamChunk> {
        order.push('model')
        yield { type: 'text-delta', index: 0, text: 'The final answer.' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    })())
    const result = await runGovernedTask(ctx, item, binding, config.nodeId, new AbortController().signal, { ref: 'research-v3', file },
      signal => prepareGovernedRun(config, item, async (url, init) => {
        if (String(url).endsWith('/prepare')) return Response.json(trustedPreparation(item))
        order.push(JSON.parse(String(init?.body)).state)
        return Response.json({ recorded: true })
      }, signal))
    expect(result.state).toBe('COMPLETED'); expect(order).toEqual(['pending', 'completed', 'model'])
    expect(JSON.stringify(result.output)).toContain(prompt)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
