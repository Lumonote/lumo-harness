import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Ask } from '../../../shared/seam-contracts/asks.ts'
import { adapterPermissionResponder } from '../src/adapter-permissions.ts'
const ask: Ask = { id: 'session:acp-engine-id', kind: 'choice', status: 'pending', realm: 'team', title: 'Edit source?', detail: 'Exact edit', requester_user_id: 'owner', source: { kind: 'session', ref: 'native', session_ref: 'remote' }, created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 30000).toISOString(), options: [{ id: 'yes', label: 'Allow', permissionKind: 'allow_once' }, { id: 'no', label: 'Reject', permissionKind: 'reject_once' }] }
describe('remote adapter human permission bridge', () => {
  it('rechecks authority before returning a previously answered callback', async () => {
    const human = vi.fn(async () => ({ answers: [{ id: ask.id, selected: ['1. Allow (allow_once)'] }] }))
    let revoked = false
    const relay = adapterPermissionResponder({ ctx: { get: () => ({ ask: human }) } } as unknown as Agent, new AbortController().signal,
      async () => { if (revoked) throw new Error('revoked') })
    expect(await relay(ask)).toEqual({ value: 'yes' })
    revoked = true
    await expect(relay(ask)).rejects.toThrow('revoked')
    expect(human).toHaveBeenCalledTimes(1)
  })
  it('does not return a cached approval after the parent has been cancelled', async () => {
    const controller = new AbortController()
    const human = async () => ({ answers: [{ id: ask.id, selected: ['1. Allow (allow_once)'] }] })
    const parent = { ctx: { get: () => ({ ask: human }) } } as unknown as Agent
    const relay = adapterPermissionResponder(parent, controller.signal, async () => {})
    expect(await relay(ask)).toEqual({ value: 'yes' })
    controller.abort(new Error('parent cancelled'))
    await expect(relay(ask)).rejects.toThrow('parent cancelled')
  })
  it('returns only the exact human-selected choice and deduplicates callbacks', async () => {
    const human = vi.fn(async () => ({ answers: [{ id: ask.id, selected: ['1. Allow (allow_once)'] }] }))
    const parent = { ctx: { get: () => ({ ask: human }) } } as unknown as Agent
    const authorize = vi.fn(async () => {})
    const relay = adapterPermissionResponder(parent, new AbortController().signal, authorize)
    expect(await Promise.all([relay(ask), relay(ask)])).toEqual([{ value: 'yes' }, { value: 'yes' }])
    expect(human).toHaveBeenCalledTimes(1)
    expect(authorize).toHaveBeenCalledTimes(3)
    await expect(relay({ ...ask, title: 'Changed edit' })).rejects.toThrow('changed')
  })
  it('fails closed when there is no human UI, the answer is custom, or authority is revoked', async () => {
    const missing = adapterPermissionResponder({ ctx: { get: () => undefined } } as unknown as Agent, new AbortController().signal, async () => {})
    expect(await missing(ask)).toEqual({})
    const parent = { ctx: { get: () => ({ ask: async () => ({ answers: [{ id: ask.id, selected: [], custom: 'yes' }] }) }) } } as unknown as Agent
    expect(await adapterPermissionResponder(parent, new AbortController().signal, async () => {})(ask)).toEqual({})
    let checks = 0
    await expect(adapterPermissionResponder(parent, new AbortController().signal, async () => { if (++checks === 2) throw new Error('revoked') })(ask)).rejects.toThrow('revoked')
  })
})
