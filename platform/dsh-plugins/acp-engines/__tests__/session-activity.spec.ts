import { expect, it } from 'vitest'
import { EngineHost } from '../src/engine-host.ts'
import { EngineRegistry } from '../src/registry.ts'
import { SessionAskBroker } from '../src/permission-asks.ts'
import { JsonRpcConnection, memoryTransportPair } from '../src/jsonrpc.ts'
import { ACP_METHODS } from '../src/acp-protocol.ts'

it('notifies platform tools of member turn start, immediate cancellation, settlement and closure', async () => {
  const [client, peer] = memoryTransportPair(), rpc = new JsonRpcConnection(peer, 0)
  rpc.onRequest(ACP_METHODS.initialize, () => ({ protocolVersion: 1 }))
  rpc.onRequest(ACP_METHODS.sessionNew, () => ({ sessionId: 'native' }))
  let finish!: (value: unknown) => void
  rpc.onRequest(ACP_METHODS.sessionPrompt, () => new Promise(resolve => { finish = resolve }))
  const registry = new EngineRegistry([{ id: 'fake', label: 'Fake', protocol: 'acp', provider: 'fake', commands: [{ bin: '/bin/sh', args: [] }] }], new Set(), { isExecutable: () => true })
  const activities: string[] = []
  const host = new EngineHost({ registry, asks: new SessionAskBroker(), connect: () => client,
    onSessionActivity: (session, activity) => { activities.push(`${session.id}:${activity}`) } })
  const scope = { realm: 'r', userId: 'u' }
  const session = await host.createSession({ ...scope, engineId: 'fake', cwd: '/tmp' })
  try {
    host.prompt(session.id, scope, 'Use your native tools')
    await new Promise(resolve => setTimeout(resolve, 5))
    host.cancel(session.id, scope)
    expect(activities).toEqual([`${session.id}:turn.started`, `${session.id}:turn.stopping`])
    finish({ stopReason: 'cancelled' })
    await new Promise(resolve => setTimeout(resolve, 5))
    host.close(session.id, scope)
    expect(activities).toEqual([`${session.id}:turn.started`, `${session.id}:turn.stopping`, `${session.id}:turn.ended`, `${session.id}:session.closed`])
  } finally { host.closeAll() }
})
