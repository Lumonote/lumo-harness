import { expect, it, vi } from 'vitest'
import { DualPluginGateway, LocalDecider, McpBridge } from '../src/index.ts'

it('cancels this turn approvals without revoking the session or allowing a late answer', async () => {
  const gateway = new DualPluginGateway({ decider: new LocalDecider() }), bridge = new McpBridge(gateway)
  const execute = vi.fn()
  gateway.register({ manifestVersion: 1, id: 'turn-cancel', title: 'Turn cancellation', pages: [], tools: [{ name: 'desktop_call', description: 'fixture', action: 'computer:interact', risk: 'high', parameters: { type: 'object' } }] }, { desktop_call: execute })
  const result = gateway.invoke('desktop_call', {}, { realm: 'r', userId: 'u', channel: 'acp', sessionRef: 'member-a' })
  await vi.waitFor(() => expect(gateway.asks.list({ status: 'pending' })).toHaveLength(1))
  const ask = gateway.asks.list()[0]!
  bridge.cancelCalls('member-b')
  expect(gateway.asks.get(ask.id)?.status).toBe('pending')
  bridge.cancelCalls('member-a')
  expect(await result).toMatchObject({ ok: false, code: 'aborted' })
  expect(gateway.asks.answer(ask.id, 'approve_once', 'u').ok).toBe(false)
  expect(execute).not.toHaveBeenCalled()
  bridge.close()
})
