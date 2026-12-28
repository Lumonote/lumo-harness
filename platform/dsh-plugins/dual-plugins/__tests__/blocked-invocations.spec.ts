import { afterEach, expect, it, vi } from 'vitest'
import { ToolAskBroker } from '../src/asks.ts'
import { FailClosedDecider, LocalDecider } from '../src/decide.ts'
import { DualPluginGateway, type BlockedToolObserver, type GatewayOptions } from '../src/gateway.ts'
import type { DualPluginManifest } from '../src/manifest.ts'

const manifest: DualPluginManifest = {
  manifestVersion: 1, id: 'example', title: '示例', pages: [], tools: [{
    name: 'example_call', action: 'example:invoke', risk: 'medium', description: '测试工具', channels: ['acp'],
    parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
  }],
}
const defaults = { realm: 'corp', userId: 'operator', projectId: 'project' }
const caller = { channel: 'acp', sessionRef: 'session' } as const
const args = { value: 'confidential' }
function setup(options: GatewayOptions = {}, approval = false) {
  const gateway = new DualPluginGateway({ defaults, decider: new LocalDecider(), ...options })
  const blocked = vi.fn<BlockedToolObserver>()
  const handler = vi.fn(() => 'ok')
  const off = gateway.register(approval ? {
    ...manifest, tools: manifest.tools.map(tool => ({ ...tool, risk: 'high' })),
  } : manifest, { example_call: handler }, blocked)
  return { gateway, blocked, handler, off }
}

afterEach(() => vi.useRealTimers())

it('audits early failures once with resolved identity but no arguments or unknown transport fields', async () => {
  const { gateway, blocked, handler, off } = setup()
  const transport = { ...caller, privateHeader: 'confidential' }
  await gateway.invoke('example_call', args, transport, AbortSignal.abort())
  await gateway.invoke('example_call', args, { ...caller, channel: 'ui' })
  await gateway.invoke('example_call', { ...args, confidential: true }, transport)
  expect(blocked.mock.calls.map(([event]) => event)).toEqual([
    { name: 'example_call', code: 'aborted', caller: { ...caller, ...defaults } },
    { name: 'example_call', code: 'channel_closed', caller: { ...caller, ...defaults, channel: 'ui' } },
    { name: 'example_call', code: 'invalid_args', caller: { ...caller, ...defaults } },
  ])
  expect(handler).not.toHaveBeenCalled()
  off()
  expect(await gateway.invoke('example_call', args, caller)).toMatchObject({ code: 'unknown_tool' })
  expect(blocked).toHaveBeenCalledTimes(3)
})

it.each(['denied', 'failed'] as const)('retains the decision call ID for %s without forwarding error details', async code => {
  const decider = code === 'denied' ? new FailClosedDecider() : {
    adapter: 'broken', async decide(): Promise<never> { throw new Error('confidential') },
  }
  const { gateway, blocked, handler } = setup({ decider })
  const identity = { ...caller, userId: 'specific', agentId: 'agent', depth: 0 }
  const result = await gateway.invoke('example_call', args, identity)
  expect(result).toMatchObject({ ok: false, code, callId: expect.any(String) })
  expect(blocked.mock.calls).toEqual([[{ name: 'example_call', code, caller: { ...defaults, ...identity }, callId: result.callId }]])
  expect(handler).not.toHaveBeenCalled()
})

it.each(['rejected', 'ask_expired', 'aborted'] as const)('observes a pending approval ending with %s', async code => {
  vi.useFakeTimers()
  const asks = new ToolAskBroker(10)
  const { gateway, blocked, handler } = setup({ asks }, true)
  const controller = new AbortController()
  const result = gateway.invoke('example_call', args, caller, controller.signal)
  await vi.advanceTimersByTimeAsync(0)
  const [ask] = asks.list({ status: 'pending' })
  expect(ask).toBeDefined()
  if (code === 'aborted') controller.abort()
  else if (code === 'rejected') asks.answer(ask!.id, 'reject', defaults.userId)
  else await vi.advanceTimersByTimeAsync(11)
  const outcome = await result
  expect(outcome).toMatchObject({ ok: false, code, askId: ask!.id })
  expect(blocked.mock.calls).toEqual([[{ name: 'example_call', code, caller: { ...defaults, ...caller }, callId: outcome.callId }]])
  expect(handler).not.toHaveBeenCalled()
})

it('does not double-audit handler failures or completed calls', async () => {
  const { gateway, blocked, handler } = setup()
  expect(await gateway.invoke('example_call', args, caller)).toMatchObject({ ok: true })
  handler.mockImplementationOnce(() => { throw new Error('handled') })
  expect(await gateway.invoke('example_call', args, caller)).toMatchObject({ ok: false, code: 'failed' })
  expect(blocked).not.toHaveBeenCalled()
})

it('fails closed without leaking a broken audit backend', async () => {
  const { gateway, blocked, handler } = setup()
  blocked.mockImplementation(() => { throw new Error('confidential') })
  const result = await gateway.invoke('example_call', {}, caller)
  expect(result).toEqual({ ok: false, code: 'failed', error: '工具调用审计失败，未执行' })
  expect(blocked).toHaveBeenCalledOnce()
  expect(handler).not.toHaveBeenCalled()
})
