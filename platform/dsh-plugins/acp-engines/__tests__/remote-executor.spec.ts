import { describe, it, expect } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { EngineHost } from '../src/engine-host.ts'
import { EngineRegistry } from '../src/registry.ts'
import { SessionAskBroker } from '../src/permission-asks.ts'
import { createAdapterExecution, registerAdapterExecution, type RemoteAdapterRequest } from '../src/remote-executor.ts'
import { JsonRpcConnection, memoryTransportPair } from '../src/jsonrpc.ts'
import { ACP_METHODS, type InitializeResponse } from '../src/acp-protocol.ts'
import type { AcpEngines } from '../src/embed.ts'

const scope = { realm: 'team', userId: 'owner' }
const request: RemoteAdapterRequest = { childId: 'child-a', realm: 'team', adapterId: 'custom', parent: { sessionId: 'parent', delegationDepth: 0 }, callbackUrl: 'http://localhost/callback', descriptor: {}, prompt: [{ type: 'text', text: 'review' }], requiredAdapterCapabilities: ['webSearch'] }
function setup(run: (rpc: JsonRpcConnection) => Promise<{ stopReason: string }>, timeoutMs = 1000, capabilities: () => InitializeResponse['agentCapabilities'] = () => ({}), recoveryIndexPath?: string) {
  const asks = new SessionAskBroker(0)
  let prompts = 0, loads = 0
  const registry = new EngineRegistry([{ id: 'custom', label: 'Custom', provider: 'custom', protocol: 'acp', commands: [{ bin: '/test', args: [] }], manifest: { id: 'custom', version: '1', protocol: 'acp', acpVersions: [1], capabilities: { webSearch: true } } }], new Set(), { isExecutable: () => true })
  const host = new EngineHost({ registry, asks, ...(recoveryIndexPath ? { recoveryIndexPath } : {}), connect: () => {
    const [client, server] = memoryTransportPair(), rpc = new JsonRpcConnection(server, 0)
    rpc.onRequest(ACP_METHODS.initialize, () => ({ protocolVersion: 1, agentCapabilities: capabilities() }))
    rpc.onRequest(ACP_METHODS.sessionNew, () => ({ sessionId: 'engine-session' }))
    rpc.onRequest(ACP_METHODS.sessionLoad, () => { loads++; return {} })
    rpc.onRequest(ACP_METHODS.sessionPrompt, async () => { prompts++; return run(rpc) })
    return client
  } })
  const execution = createAdapterExecution({ host, asks } as AcpEngines, async () => scope, timeoutMs)
  return { host, asks, execution, prompts: () => prompts, loads: () => loads }
}
describe('remote ACP execution', () => {
  it('rejects a concurrent continuation without terminating the running session', async () => {
    let finish!: () => void, started!: () => void
    const running = new Promise<void>(resolve => { started = resolve })
    const completion = new Promise<void>(resolve => { finish = resolve })
    const fixture = setup(async () => { started(); await completion; return { stopReason: 'end_turn' } }, 1000, () => ({ loadSession: true }))
    const first = fixture.execution.run({ request: { ...request, descriptor: { mode: 'continuable' } }, cwd: tmpdir(), signal: new AbortController().signal })
    try {
      await running
      const session = fixture.host.list(scope)[0]!
      await expect(fixture.execution.run({ request: { ...request, childId: 'overlapping-turn', adapterSessionId: session.id }, cwd: tmpdir(), signal: new AbortController().signal })).rejects.toThrow()
      expect(fixture.host.get(session.id, scope)?.state).toBe('running')
      finish()
      expect(await first).toMatchObject({ ok: true, stopReason: 'completed' })
      expect(fixture.prompts()).toBe(1)
    } finally { finish(); await first.catch(() => {}); fixture.host.closeAll() }
  })
  it('resumes the same durable engine session after host restart and never replays a completed request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lumo-remote-session-'))
    const path = join(dir, 'sessions.json')
    const run = async () => ({ stopReason: 'end_turn' })
    const first = setup(run, 1000, () => ({ loadSession: true }), path)
    let second: ReturnType<typeof setup> | undefined
    try {
      const result = await first.execution.run({ request: { ...request, descriptor: { mode: 'continuable' } }, cwd: tmpdir(), signal: new AbortController().signal })
      expect(result.adapterSession).toMatchObject({ resumable: true })
      const id = result.adapterSession!.id
      expect(first.host.get(id, scope)?.state).toBe('detached')
      first.host.closeAll()
      second = setup(run, 1000, () => ({ loadSession: true }), path)
      const next = { ...request, childId: 'next-turn', adapterSessionId: id }
      expect(await second.execution.run({ request: next, cwd: tmpdir(), signal: new AbortController().signal })).toMatchObject({ ok: true, adapterSession: { id, resumable: true } })
      expect(second.loads()).toBe(1)
      expect(await second.execution.run({ request: next, cwd: tmpdir(), signal: new AbortController().signal })).toMatchObject({ ok: false, code: 'ADAPTER_ALREADY_COMPLETED' })
      expect(second.prompts()).toBe(1)
      await expect(second.execution.run({ request: { ...next, childId: 'foreign', parent: { ...request.parent, sessionId: 'other-parent' } }, cwd: tmpdir(), signal: new AbortController().signal })).rejects.toThrow('authorized parent')
    } finally { first.host.closeAll(); second?.host.closeAll(); rmSync(dir, { recursive: true, force: true }) }
  })
  it('rejects continuation when the actual handshake cannot load a session', async () => {
    const fixture = setup(async () => ({ stopReason: 'end_turn' }))
    try {
      await expect(fixture.execution.run({ request: { ...request, descriptor: { mode: 'continuable' } }, cwd: tmpdir(), signal: new AbortController().signal })).rejects.toThrow('durable continuation')
      expect(fixture.prompts()).toBe(0)
    } finally { fixture.host.closeAll() }
  })

  it('keeps each live session handshake separate from later inventory refreshes', async () => {
    let image = false
    const fixture = setup(async () => ({ stopReason: 'end_turn' }), 1000, () => ({ promptCapabilities: { image } }))
    try {
      const first = await fixture.host.createSession({ ...scope, engineId: 'custom', cwd: tmpdir() })
      image = true
      const second = await fixture.host.createSession({ ...scope, engineId: 'custom', cwd: tmpdir() })
      expect(fixture.host.adapterManifest('custom', first.id)?.capabilities.image).toBe(false)
      expect(fixture.host.adapterManifest('custom', second.id)?.capabilities.image).toBe(true)
    } finally { fixture.host.closeAll() }
  })
  it('publishes its execution seam on a real host context without starting unbound CLI probes', async () => {
    const ctx = new Context()
    try {
      registerAdapterExecution(ctx, { LUMO_ADAPTER_REGISTRY_URL: 'http://registry.invalid', LUMO_CONTROL_PLANE_TOKEN: 'service', LUMO_REALM: 'team', LUMO_NODE_ID: 'node-a' })
      expect(ctx.get('adapterExecution')).toHaveProperty('run')
    } finally { await ctx.fiber.dispose() }
  })
  it('uses the selected adapter, validates capabilities, and returns its actual output', async () => {
    const fixture = setup(async rpc => {
      rpc.notify(ACP_METHODS.sessionUpdate, { sessionId: 'engine-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reviewed' } } })
      return { stopReason: 'end_turn' }
    })
    try {
      const result = await fixture.execution.run({ request, cwd: tmpdir(), signal: new AbortController().signal })
      expect(result).toMatchObject({ runId: 'child-a', ok: true, stopReason: 'completed', output: [{ type: 'text', text: 'reviewed' }] })
      expect(fixture.prompts()).toBe(1)
      await expect(fixture.execution.run({ request: { ...request, requiredAdapterCapabilities: ['computerUse'] }, cwd: tmpdir(), signal: new AbortController().signal })).rejects.toThrow('does not satisfy')
      expect(fixture.prompts()).toBe(1)
    } finally { fixture.host.closeAll() }
  })
  it('never approves a tool request on behalf of the remote owner', async () => {
    let answer: unknown
    const fixture = setup(async rpc => {
      answer = await rpc.request(ACP_METHODS.requestPermission, { sessionId: 'engine-session', toolCall: { toolCallId: 'write', kind: 'edit' }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }] }, 0)
      return { stopReason: 'cancelled' }
    })
    try {
      expect(await fixture.execution.run({ request, cwd: tmpdir(), signal: new AbortController().signal })).toMatchObject({ stopReason: 'aborted' })
      expect(answer).toEqual({ outcome: { outcome: 'cancelled' } })
    } finally { fixture.host.closeAll() }
  })
  it('relays the exact native permission to the owner and accepts no other option', async () => {
    let answer: unknown
    const fixture = setup(async rpc => {
      answer = await rpc.request(ACP_METHODS.requestPermission, { sessionId: 'engine-session', toolCall: { toolCallId: 'write', kind: 'edit' }, options: [{ optionId: 'yes', name: 'Allow once', kind: 'allow_once' }] }, 0)
      return { stopReason: 'end_turn' }
    })
    const execution = createAdapterExecution({ host: fixture.host, asks: fixture.asks } as AcpEngines, async () => scope, 1000, async (_request, ask) => {
      expect(ask.requester_user_id).toBe('owner')
      return { value: 'yes' }
    })
    try {
      expect(await execution.run({ request, cwd: tmpdir(), signal: new AbortController().signal })).toMatchObject({ ok: true })
      expect(answer).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } })
    } finally { fixture.host.closeAll() }
  })
  it('terminates an unresponsive adapter with a failed receipt at its deadline', async () => {
    const fixture = setup(async () => new Promise(() => {}), 30)
    try { expect(await fixture.execution.run({ request, cwd: tmpdir(), signal: new AbortController().signal })).toMatchObject({ ok: false, code: 'ADAPTER_TIMEOUT' }) }
    finally { fixture.host.closeAll() }
  })
  it('reports an adapter failure as a failed receipt', async () => {
    const fixture = setup(async () => { throw new Error('provider unavailable') })
    try { expect(await fixture.execution.run({ request, cwd: tmpdir(), signal: new AbortController().signal })).toMatchObject({ ok: false, code: 'ADAPTER_FAILED' }) }
    finally { fixture.host.closeAll() }
  })
  it('rejects native sandbox policies before launching a CLI', async () => {
    const fixture = setup(async () => ({ stopReason: 'end_turn' }))
    try { await expect(fixture.execution.run({ request: { ...request, parent: { ...request.parent, sandboxMode: 'read-only' } }, cwd: tmpdir(), signal: new AbortController().signal })).rejects.toThrow('cannot honor'); expect(fixture.prompts()).toBe(0) }
    finally { fixture.host.closeAll() }
  })
})
