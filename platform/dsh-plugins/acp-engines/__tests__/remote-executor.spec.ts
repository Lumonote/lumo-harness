import { describe, it, expect } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { tmpdir } from 'node:os'
import { EngineHost } from '../src/engine-host.ts'
import { EngineRegistry } from '../src/registry.ts'
import { SessionAskBroker } from '../src/permission-asks.ts'
import { createAdapterExecution, registerAdapterExecution, type RemoteAdapterRequest } from '../src/remote-executor.ts'
import { JsonRpcConnection, memoryTransportPair } from '../src/jsonrpc.ts'
import { ACP_METHODS, type InitializeResponse } from '../src/acp-protocol.ts'
import type { AcpEngines } from '../src/embed.ts'

const scope = { realm: 'team', userId: 'owner' }
const request: RemoteAdapterRequest = { childId: 'child-a', realm: 'team', adapterId: 'custom', parent: { sessionId: 'parent', delegationDepth: 0 }, callbackUrl: 'http://localhost/callback', descriptor: {}, prompt: [{ type: 'text', text: 'review' }], requiredAdapterCapabilities: ['webSearch'] }
function setup(run: (rpc: JsonRpcConnection) => Promise<{ stopReason: string }>, timeoutMs = 1000, capabilities: () => InitializeResponse['agentCapabilities'] = () => ({})) {
  const asks = new SessionAskBroker(0)
  let prompts = 0
  const registry = new EngineRegistry([{ id: 'custom', label: 'Custom', provider: 'custom', protocol: 'acp', commands: [{ bin: '/test', args: [] }], manifest: { id: 'custom', version: '1', protocol: 'acp', acpVersions: [1], capabilities: { webSearch: true } } }], new Set(), { isExecutable: () => true })
  const host = new EngineHost({ registry, asks, connect: () => {
    const [client, server] = memoryTransportPair(), rpc = new JsonRpcConnection(server, 0)
    rpc.onRequest(ACP_METHODS.initialize, () => ({ protocolVersion: 1, agentCapabilities: capabilities() }))
    rpc.onRequest(ACP_METHODS.sessionNew, () => ({ sessionId: 'engine-session' }))
    rpc.onRequest(ACP_METHODS.sessionPrompt, async () => { prompts++; return run(rpc) })
    return client
  } })
  const execution = createAdapterExecution({ host, asks } as AcpEngines, async () => scope, timeoutMs)
  return { host, asks, execution, prompts: () => prompts }
}
describe('remote ACP execution', () => {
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
