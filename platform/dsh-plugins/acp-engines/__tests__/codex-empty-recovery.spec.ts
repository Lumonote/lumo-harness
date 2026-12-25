import { afterEach, describe, expect, it, vi } from 'vitest'
import { bridgeCodexToAcp, CODEX_METHODS } from '../src/codex-bridge.ts'
import { EngineHost } from '../src/engine-host.ts'
import { JsonRpcConnection, memoryTransportPair, RpcRemoteError } from '../src/jsonrpc.ts'
import { SessionAskBroker } from '../src/permission-asks.ts'
import { EngineRegistry } from '../src/registry.ts'
import { SqliteConversationStore } from '../src/sqlite-conversation-store.ts'

const scope = { realm: 'r', userId: 'u', projectId: 'p' }
const cwd = process.cwd()
const missing = 'no rollout found for thread id thread-1'
const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

async function fixture(error = missing) {
  const store = new SqliteConversationStore()
  const registry = new EngineRegistry([{ id: 'codex', label: 'Codex', protocol: 'codex-app-server', provider: 'codex',
    commands: [{ bin: '/bin/sh', args: [] }] }], new Set(), { isExecutable: () => true })
  let count = 0
  const start = vi.fn(() => ({ thread: { id: `thread-${++count}` }, model: 'default' }))
  const resume = vi.fn(() => { throw new RpcRemoteError(-32602, error) })
  const prompt = vi.fn()
  const host = new EngineHost({ registry, asks: new SessionAskBroker(0), conversationStore: store, connect: () => {
    const [client, server] = memoryTransportPair()
    const peer = new JsonRpcConnection(server)
    peer.onRequest(CODEX_METHODS.initialize, () => ({ userAgent: 'codex/test' }))
    peer.onRequest('model/list', () => ({ data: [{ model: 'default' }, { model: 'chosen' }] }))
    peer.onRequest(CODEX_METHODS.threadStart, start)
    peer.onRequest(CODEX_METHODS.threadResume, resume)
    peer.onRequest(CODEX_METHODS.turnStart, params => {
      prompt(params)
      peer.notify(CODEX_METHODS.turnCompleted, { threadId: (params as { threadId: string }).threadId, turn: { id: 'turn', status: 'completed' } })
      return { turn: { id: 'turn' } }
    })
    return bridgeCodexToAcp(client)
  } })
  cleanups.push(() => { host.closeAll(); store.close() })
  const session = await host.createSession({ ...scope, cwd, engineId: 'codex', title: 'project chat', modelId: 'chosen' })
  return { host, store, session, start, resume, prompt }
}

describe('Codex thread recovery', () => {
  it('replaces a missing empty thread in the original Lumo conversation, preserving the project and model', async () => {
    const { host, session, start, resume, prompt } = await fixture()
    host.release(session.id, scope)
    const restored = await host.resume(session.id, scope)
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'thread-1', cwd }))
    expect(start).toHaveBeenCalledTimes(2)
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ cwd }))
    expect(restored).toMatchObject({ ...scope, id: session.id, cwd, title: session.title, engineSessionId: 'thread-2',
      state: 'idle', modelId: 'chosen', models: { currentModelId: 'chosen' } })
    expect(host.list(scope)).toHaveLength(1)
    expect(prompt).not.toHaveBeenCalled()
    expect(host.prompt(session.id, scope, 'hello')).toEqual({ ok: true })
    await vi.waitFor(() => expect(host.get(session.id, scope)?.state).toBe('idle'))
    expect(prompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: 'thread-2', model: 'chosen' }))
  })

  it('preserves the original transcript when a nonempty thread is missing', async () => {
    const { host, session, start, prompt } = await fixture()
    expect(host.prompt(session.id, scope, 'old message')).toEqual({ ok: true })
    await vi.waitFor(() => expect(host.get(session.id, scope)?.state).toBe('idle'))
    host.release(session.id, scope)
    const events = host.history(session.id, scope)!.events
    await expect(host.resume(session.id, scope)).rejects.toThrow()
    expect(start).toHaveBeenCalledTimes(1)
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(host.history(session.id, scope)!.events).toEqual(events)
    expect(host.get(session.id, scope)?.engineSessionId).toBe('thread-1')
  })

  it('does not assume incomplete history is empty', async () => {
    const { host, store, session, start } = await fixture()
    host.release(session.id, scope)
    store.put({ ...store.get(session.id)!, historyIncomplete: true })
    await expect(host.resume(session.id, scope)).rejects.toThrow()
    expect(start).toHaveBeenCalledTimes(1)
  })

  it.each(['permission denied', 'no rollout found for thread id another-thread'])('propagates unrelated failures (%s)', async error => {
    const { host, session, start } = await fixture(error)
    host.release(session.id, scope)
    await expect(host.resume(session.id, scope)).rejects.toThrow(error)
    expect(start).toHaveBeenCalledTimes(1)
  })
})
