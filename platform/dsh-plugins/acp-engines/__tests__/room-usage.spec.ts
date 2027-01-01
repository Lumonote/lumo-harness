import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { EngineHost } from '../src/engine-host.ts'
import { JsonRpcConnection, memoryTransportPair } from '../src/jsonrpc.ts'
import { SessionAskBroker } from '../src/permission-asks.ts'
import { EngineRegistry } from '../src/registry.ts'
import { RoleRooms } from '../src/role-rooms.ts'
import { antigravityQuota, codexQuota, RoomUsageReader, type ScopedEngineUsage } from '../src/room-usage.ts'
import { ACP_PREFIX, handleAcpRoute } from '../src/routes.ts'

const scope = { realm: 'local', userId: 'owner', projectId: 'example' }
const weekly = { usedPercent: 52, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 3600 }
const limits = { planType: 'pro', primary: { usedPercent: 0, windowDurationMins: 300 }, secondary: weekly }

describe('group account usage', () => {
  it('reads the Codex quota bucket without disclosing account details, credit IDs or unrelated limits', () => {
    const quota = codexQuota({ accountId: 'secret', rateLimitsByLimitId: { codex: { ...limits, credits: 'secret' } }, rateLimits: { primary: weekly } })
    expect(quota).toEqual({ plan: 'Pro', updatedAt: expect.any(String), windows: [
      { scope: 'account', label: '5 小时', usedPercent: 0 },
      { scope: 'account', label: '每周', usedPercent: 52, resetsAt: new Date(weekly.resetsAt * 1000).toISOString() },
    ] })
    expect(codexQuota({ rateLimits: limits }).windows).toEqual(quota.windows)
    expect(codexQuota({ rateLimits: { primary: { usedPercent: -1 }, secondary: { usedPercent: 101 } } })).toMatchObject({ windows: [], reason: expect.any(String) })
    expect(codexQuota({ usage: { used: 42, size: 100 } }).windows).toEqual([])
    expect(codexQuota({ rateLimits: { ...limits, limitId: 'other' } }).windows).toEqual([])
    expect(codexQuota({ rateLimits: { primary: { usedPercent: 100, resetsAt: 'invalid' } } }).windows).toEqual([])
  })

  it('converts grouped Antigravity remaining fractions, ignoring empty reset times and turn tokens', () => {
    const result = antigravityQuota({ usage: { total_tokens: 453 }, command: { name: 'usage', data: { groups: [
      { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] },
      { name: 'Third-party', buckets: [{ window: 'five_hour', remaining_fraction: 0.77, reset_time: '2026-12-26T03:00:00Z' }, { window: 'weekly', remaining_fraction: null }] },
    ] } } })
    expect(result.windows).toEqual([
      { scope: 'group', label: 'Gemini · 每周', usedPercent: 0 },
      { scope: 'group', label: 'Third-party · 5 小时', usedPercent: 23, resetsAt: '2026-12-26T03:00:00.000Z' },
    ])
    expect(antigravityQuota({ usage: { total_tokens: 7 } }).windows).toEqual([])
    expect(antigravityQuota({ command: { name: 'usage', data: { groups: [
      { name: 'One', buckets: [{ remaining_fraction: 0 }] }, { name: 'Two', buckets: [{ remaining_fraction: 0.5 }] },
      { name: 'Three', buckets: [{ remaining_fraction: 0, reset_time: 'invalid' }] },
    ] } } }).windows).toMatchObject([{ scope: 'group', usedPercent: 100 }, { scope: 'group', usedPercent: 50 }])
  })

  it('checks local access and room ownership before querying only member engines, without creating a thread', async () => {
    const registry = new EngineRegistry(undefined, undefined, { isExecutable: path => path.endsWith('/codex') })
    const asks = new SessionAskBroker(), calls: string[] = []
    const closed = vi.fn()
    const host = new EngineHost({ registry, asks, connect: (engine, spec) => {
      calls.push(engine.definition.id, spec.cwd)
      const [client, server] = memoryTransportPair()
      server.onClose(closed)
      server.onMessage(message => calls.push(message.method!))
      const rpc = new JsonRpcConnection(server)
      rpc.onRequest('initialize', () => ({}))
      rpc.onRequest('account/rateLimits/read', () => ({ rateLimits: limits }))
      return client
    } })
    const rooms = new RoleRooms(host)
    rooms.create({ id: 'team', name: 'Team', cwd: process.cwd(), coordinatorId: 'a', roles: [
      { id: 'a', name: 'A', instruction: 'Lead', engineId: 'codex' },
      { id: 'b', name: 'B', instruction: 'Review', engineId: 'claude-code' },
      { id: 'c', name: 'C', instruction: 'Test', engineId: 'codex' },
    ] }, scope)
    const read = async (identity = scope, address = '127.0.0.1') => {
      const req = { method: 'GET', headers: { host: 'localhost:3080' }, socket: { remoteAddress: address } } as IncomingMessage
      let status = 0, body: ScopedEngineUsage | undefined
      const res = Object.assign(new EventEmitter(), {
        writeHead(code: number) { status = code }, end(json: string) { body = JSON.parse(json) },
      }) as unknown as ServerResponse
      expect(await handleAcpRoute(req, res, ACP_PREFIX + '/rooms/team/usage', { host, asks, rooms, identity, readBody: async () => Buffer.alloc(0) })).toBe(true)
      return { status, body }
    }
    try {
      expect((await read(scope, '203.0.113.1')).status).toBe(403)
      expect((await read({ ...scope, userId: 'another' })).status).toBe(404)
      expect((await read({ ...scope, projectId: 'other' })).status).toBe(404)
      expect(calls).toEqual([])
      const { status, body } = await read()
      expect(status).toBe(200)
      expect(body?.identity).toEqual(scope)
      expect(body?.engines).toMatchObject([
        { engineId: 'codex', plan: 'Pro', windows: [{ usedPercent: 0 }, { usedPercent: 52 }] },
        { engineId: 'claude-code', windows: [], reason: expect.any(String) },
      ])
      expect(calls).toEqual(['codex', homedir(), 'initialize', 'initialized', 'account/rateLimits/read'])
      expect(closed).toHaveBeenCalledOnce()
      expect(host.list(scope)).toEqual([])
    } finally { rooms.dispose(); host.closeAll() }
  })

  it('shares concurrent reads, releases a cancelled reader and never returns raw failures', async () => {
    const closed = vi.fn(), open = vi.fn(() => {
      const [client, server] = memoryTransportPair()
      server.onClose(closed)
      const rpc = new JsonRpcConnection(server)
      rpc.onRequest('initialize', () => ({}))
      rpc.onRequest('account/rateLimits/read', () => { throw new Error('private data') })
      return client
    })
    const reader = new RoomUsageReader(open, () => { throw new Error('private data') })
    const one = new AbortController(), two = new AbortController()
    const first = reader.read(['codex'], one.signal)
    const second = reader.read(['codex-acp', 'antigravity'], two.signal)
    one.abort()
    await expect(first).rejects.toThrow()
    const result = await second
    expect(result.engines.every(item => item.windows.length === 0 && item.reason)).toBe(true)
    expect(JSON.stringify(result)).not.toContain('private data')
    expect(open).toHaveBeenCalledOnce()
    expect(closed).toHaveBeenCalledOnce()
    const pending = reader.read(['codex'], two.signal)
    two.abort()
    await expect(pending).rejects.toThrow()
    expect(open).toHaveBeenCalledTimes(2)
    expect(closed).toHaveBeenCalledTimes(2)
  })
})
