import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ConnectedRunners } from '../src/connected-runners.ts'
import type { ConnectedServers } from '../src/connected-servers.ts'
import type { ConnectedProjects } from '../src/connected-projects.ts'
import type { AcpEngines } from '../../acp-engines/src/embed.ts'

const identity = { realm: 'local', userId: 'alice', roles: ['user'] }, connectionId = 'a'.repeat(64)
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn() })
function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), 'lumo-runners-test-'))
  const verify = vi.fn(async () => ({ origin: 'https://team.example.com', account: { realm: 'org-a', userId: 'user-a' } }))
  const list = vi.fn(() => [{ enabled: true, realm: 'org-a', userId: 'user-a' }])
  const stop = vi.fn(async () => {}), sockets = new Set<string>()
  const inspect = vi.fn(async (_taskId: string, _runId: string) => undefined), answer = vi.fn(async (_taskId: string, _runId: string, _askId: string, _value: string) => ({ ok: true }))
  const start = vi.fn(async (options: { socketPath: string; connectionId: string }) => {
    sockets.add(dirname(options.socketPath))
    return { stop, inspect, answer, status: () => ({ socketPath: options.socketPath, connectionId: options.connectionId, ready: true, active: 0 }) }
  })
  const options = { stateDir, servers: { verify } as unknown as ConnectedServers, projects: { list } as unknown as ConnectedProjects, engines: {} as AcpEngines }
  const manager = new ConnectedRunners(options, start)
  cleanup.push(async () => { await manager.close(); rmSync(stateDir, { recursive: true, force: true }); for (const path of sockets) rmSync(path, { recursive: true, force: true }) })
  return { manager, options, start, stop, verify, list, stateDir, inspect, answer }
}
describe('managed local runner lifecycle', () => {
  it('requires an enabled project and server identity before any runner starts', async () => {
    const f = fixture(); f.list.mockReturnValue([])
    await expect(f.manager.enable(identity, connectionId)).rejects.toMatchObject({ status: 409 })
    expect(f.start).not.toHaveBeenCalled()
    expect(f.manager.status(identity, connectionId)).toMatchObject({ enabled: false, ready: false })
  })
  it('serializes enabling and publishes private account-bound fresh registry without credentials', async () => {
    const f = fixture()
    await Promise.all([f.manager.enable(identity, connectionId), f.manager.enable(identity, connectionId)])
    expect(f.start).toHaveBeenCalledTimes(1)
    const registry = JSON.parse(readFileSync(join(f.stateDir, 'connected-runners.json'), 'utf8'))
    expect(registry).toMatchObject({ version: 1, pid: process.pid, runners: [{ realm: 'org-a', userId: 'user-a', origin: 'https://team.example.com', connectionId, ready: true }] })
    expect(Date.now() - registry.updatedAtMs).toBeLessThan(1000)
    expect(Buffer.byteLength(registry.runners[0].socketPath)).toBeLessThan(104)
    expect(statSync(join(f.stateDir, 'connected-runners.json')).mode & 0o777).toBe(0o600)
    expect(f.manager.status({ ...identity, userId: 'bob' }, connectionId)).toMatchObject({ enabled: false, ready: false })
  })
  it('persists consent, uses a new socket generation after restart, and persists explicit stop', async () => {
    const f = fixture(); await f.manager.enable(identity, connectionId)
    const previous = f.manager.status(identity, connectionId).socketPath
    await f.manager.close()
    const second = new ConnectedRunners(f.options, f.start)
    try {
      await second.restore()
      expect(second.status(identity, connectionId).socketPath).not.toBe(previous)
      await second.disable(identity, connectionId)
      expect(JSON.parse(readFileSync(join(f.stateDir, 'connected-runner-consents.json'), 'utf8'))).toEqual([])
      expect(JSON.parse(readFileSync(join(f.stateDir, 'connected-runners.json'), 'utf8')).runners).toEqual([])
    } finally { await second.close() }
  })
  it('resolves approvals only in the caller-owned connection and never accepts a browser session scope', async () => {
    const f = fixture(); await f.manager.enable(identity, connectionId)
    await expect(f.manager.execution(identity, connectionId, 'task', 'run')).resolves.toMatchObject({ executions: [], identity })
    expect(f.inspect).toHaveBeenLastCalledWith('task', 'run')
    const body = { taskId: 'task', runId: 'run', askId: 'run:dual-ask', value: 'approve_once', sessionScope: { realm: 'forged', userId: 'admin' } }
    await expect(f.manager.answer({ ...identity, userId: 'bob' }, connectionId, body)).rejects.toMatchObject({ status: 409 })
    await expect(f.manager.answer(identity, 'b'.repeat(64), body)).rejects.toMatchObject({ status: 409 })
    expect(f.answer).not.toHaveBeenCalled()
    await expect(f.manager.answer(identity, connectionId, body)).resolves.toEqual({ ok: true })
    expect(f.answer).toHaveBeenCalledExactlyOnceWith('task', 'run', 'run:dual-ask', 'approve_once')
    f.verify.mockRejectedValue(new Error('account revoked'))
    await expect(f.manager.answer(identity, connectionId, body)).rejects.toThrow('revoked')
    expect(f.answer).toHaveBeenCalledTimes(1)
  })
})
