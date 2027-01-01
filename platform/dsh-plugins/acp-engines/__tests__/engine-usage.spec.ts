import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { EngineHost } from '../src/engine-host.ts'
import { JsonRpcConnection, memoryTransportPair } from '../src/jsonrpc.ts'
import { SessionAskBroker } from '../src/permission-asks.ts'
import { EngineRegistry, type EngineDefinition } from '../src/registry.ts'
import { ACP_PREFIX, handleAcpRoute } from '../src/routes.ts'

const path = ACP_PREFIX + '/engines/usage'
const identity = { realm: 'local', userId: 'owner', projectId: 'work' }
const hosts: EngineHost[] = []
afterEach(() => { for (const host of hosts.splice(0)) host.closeAll() })

function fixture() {
  const asks = new SessionAskBroker()
  const definitions = ['codex', 'codex-acp', 'antigravity', 'missing', 'ondemand', 'other'].map((id): EngineDefinition => ({
    id, label: id, provider: id, protocol: id === 'codex' ? 'codex-app-server' : 'acp',
    commands: [{ bin: id, args: id === 'ondemand' ? ['-y'] : [] }],
  }))
  const registry = new EngineRegistry(definitions, new Set(['antigravity']), { isExecutable: bin => basename(bin) !== 'missing' })
  const refreshAdapters = vi.fn(async () => {})
  const quota = vi.fn<() => unknown>(() => ({ accountId: 'private', rateLimits: { primary: { usedPercent: 75 } } }))
  const closed = vi.fn()
  const host = new EngineHost({ asks, registry, refreshAdapters, connect: engine => {
    expect(engine.definition.id).toBe('codex')
    const [client, server] = memoryTransportPair()
    server.onClose(closed)
    const rpc = new JsonRpcConnection(server)
    rpc.onRequest('initialize', () => ({}))
    rpc.onRequest('account/rateLimits/read', quota)
    return client
  } })
  hosts.push(host)
  const readBody = vi.fn(async () => Buffer.alloc(0))
  const read = (options: { method?: string; address?: string; headers?: Record<string, string>; query?: string } = {}) => {
    const req = { method: options.method ?? 'GET', url: path + (options.query ?? ''), headers: { host: 'localhost:3080', ...options.headers },
      socket: { remoteAddress: options.address ?? '127.0.0.1' } } as IncomingMessage
    const writeHead = vi.fn(), end = vi.fn()
    const res = Object.assign(new EventEmitter(), { writeHead, end, destroyed: false })
    const done = handleAcpRoute(req, res as unknown as ServerResponse, path, { host, asks, identity, readBody })
    return { done, writeHead, end, disconnect() { res.destroyed = true; res.emit('close') } }
  }
  return { host, read, readBody, refreshAdapters, closed, quota }
}

it('includes only available installed engines, shares aliases and never starts an Agent session', async () => {
  const f = fixture()
  const { done, end, writeHead } = f.read({ headers: { origin: 'http://localhost:3080', 'sec-fetch-site': 'same-origin' } })
  expect(await done).toBe(true)
  expect(writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'cache-control': 'no-store' }))
  const usage = { windows: [{ scope: 'account', label: '主额度', usedPercent: 75 }], updatedAt: expect.any(String) }
  expect(JSON.parse(end.mock.calls[0]![0])).toEqual({ identity, engines: [
    { engineId: 'codex', ...usage }, { engineId: 'codex-acp', ...usage },
    { engineId: 'other', windows: [], reason: expect.any(String) },
  ] })
  expect(f.quota).toHaveBeenCalledOnce()
  expect(f.closed).toHaveBeenCalledOnce()
  expect(f.host.list(identity)).toEqual([])
})

it('rejects foreign requests, user-provided selectors, bodies and unsupported methods before any probe', async () => {
  const f = fixture()
  for (const [options, status] of [
    [{ address: '192.0.2.4' }, 403], [{ headers: { host: 'remote.test' } }, 403],
    [{ headers: { origin: 'http://localhost:4567' } }, 403], [{ headers: { 'sec-fetch-site': 'same-site' } }, 403],
    [{ headers: { 'sec-fetch-site': 'cross-site' } }, 403], [{ query: '?engine=codex' }, 400],
    [{ headers: { 'content-length': '8' } }, 400], [{ headers: { 'transfer-encoding': 'chunked' } }, 400],
    [{ method: 'POST' }, 405], [{ method: 'HEAD' }, 405],
  ] as const) {
    const call = f.read(options)
    expect(await call.done).toBe(true)
    expect(call.writeHead).toHaveBeenCalledWith(status, expect.any(Object))
  }
  expect(f.readBody).not.toHaveBeenCalled()
  expect(f.refreshAdapters).not.toHaveBeenCalled()
  expect(f.quota).not.toHaveBeenCalled()
})

it('refreshes account state on the next read, drops expired windows and redacts inventory failures', async () => {
  const f = fixture()
  const expired = { usedPercent: 100, resetsAt: 1700000000 }
  f.quota.mockReturnValueOnce({ rateLimits: { primary: expired, secondary: { usedPercent: 0 } } })
    .mockReturnValueOnce({ rateLimits: { primary: expired } })
  const first = f.read()
  await first.done
  expect(JSON.parse(first.end.mock.calls[0]![0]).engines[0].windows).toEqual([{ scope: 'account', label: '次级额度', usedPercent: 0 }])
  const second = f.read()
  await second.done
  expect(JSON.parse(second.end.mock.calls[0]![0]).engines[0]).toEqual({ engineId: 'codex', windows: [], reason: expect.stringContaining('刷新') })
  f.refreshAdapters.mockRejectedValueOnce(new Error('private account details'))
  const failed = f.read()
  await failed.done
  expect(failed.writeHead).toHaveBeenCalledWith(503, expect.any(Object))
  expect(failed.end.mock.calls[0]![0]).not.toContain('private')
  expect(f.quota).toHaveBeenCalledTimes(2)
})

it('stops during inventory refresh when the requesting page leaves', async () => {
  const f = fixture()
  const call = f.read()
  call.disconnect()
  await call.done
  expect(call.writeHead).not.toHaveBeenCalled()
  expect(f.quota).not.toHaveBeenCalled()
})

it('cancels one of two concurrent readers without interrupting the other', async () => {
  const f = fixture()
  let finish!: () => void
  f.quota.mockReturnValue(new Promise(resolve => { finish = () => resolve({ rateLimits: { primary: { usedPercent: 33 } } }) }))
  const first = f.read(), second = f.read()
  await vi.waitFor(() => expect(f.quota).toHaveBeenCalledOnce())
  first.disconnect()
  await first.done
  expect(first.writeHead).not.toHaveBeenCalled()
  expect(f.closed).not.toHaveBeenCalled()
  finish()
  await second.done
  expect(JSON.parse(second.end.mock.calls[0]![0]).engines[0].windows[0].usedPercent).toBe(33)
  expect(f.closed).toHaveBeenCalledOnce()
})
