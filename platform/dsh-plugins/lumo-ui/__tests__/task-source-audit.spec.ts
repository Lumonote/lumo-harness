import { afterEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSourceAudit, type SourceAudit, type SourceAuditEvent } from '../src/task-source-audit.ts'

const owner = { realm: 'tenant-a', userId: 'oauth2|person@example.test' }
const event: SourceAuditEvent = {
  ...owner, requestId: 'request-1', channel: 'chat', operation: 'execute', status: 'requested',
  sessionId: 'acp:abc', provider: 'k8s', instance: 'instance-001', action: 'scale', resource: 'team/checkout:3',
}
const stores: SourceAudit[] = []
const directories: string[] = []
function temporary() {
  const dir = mkdtempSync(join(tmpdir(), 'lumo-audit-'))
  directories.push(dir)
  return dir
}
function store(stateDir = ':memory:') {
  const value = createSourceAudit(stateDir)
  stores.push(value)
  return value
}
afterEach(() => {
  for (const audit of stores.splice(0)) audit.close()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('persists distinct lifecycle events, scoped by exact user and tenant across restarts', () => {
  const stateDir = temporary()
  const audit = store(stateDir)
  audit.record(event)
  audit.record({ ...event, status: 'pending' })
  audit.record({ ...event, status: 'denied', code: 'role_missing' })
  audit.record({ ...event, userId: 'someone-else', status: 'succeeded' })
  audit.record({ ...event, realm: 'tenant-b', status: 'failed' })
  audit.close()
  expect(() => audit.record(event)).toThrow()
  const reopened = store(stateDir)
  const logs = reopened.list(owner)
  expect(logs.map(entry => entry.status)).toEqual(['denied', 'pending', 'requested'])
  expect(new Set(logs.map(entry => entry.id)).size).toBe(3)
  expect(logs[2]).toEqual({ ...event, id: expect.any(String), at: expect.any(Number) })
  expect(logs[0]?.code).toBe('role_missing')
  expect(reopened.list(owner, 1)).toEqual(logs.slice(0, 1))
  expect(reopened.list({ ...owner, userId: 'someone-else' }).map(entry => entry.status)).toEqual(['succeeded'])
  expect(reopened.list({ ...owner, realm: 'tenant-b' }).map(entry => entry.status)).toEqual(['failed'])
  if (process.platform !== 'win32') {
    const dir = join(stateDir, 'task-source-audit')
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(join(dir, 'events.sqlite')).mode & 0o777).toBe(0o600)
  }
})

it('stores only allowlisted metadata and never writes request bodies, phrases, issuer subjects or upstream errors', () => {
  const stateDir = temporary()
  const audit = store(stateDir)
  const unsafe = {
    ...event, channel: 'panel' as const, action: 'Authorization:privateKey', resource: 'https://private-host/path?token=rawToken',
    code: 'internal\nrawException', sessionId: 'secret:sessionToken', provider: 'glpat-personalToken', instance: 'token=bad',
    input: { details: 'privateBody' }, phrase: '确认 392801', confirmationId: 'privateTicket',
    error: new Error('businessProblem'), response: { access_token: 'upstreamSecret' },
  }
  audit.record(unsafe)
  const entry = audit.list(owner)[0]
  expect(entry).toEqual({ ...owner, channel: 'panel', operation: 'execute', requestId: 'request-1', status: 'requested',
    id: expect.any(String), at: expect.any(Number) })
  const directory = join(stateDir, 'task-source-audit')
  for (const file of readdirSync(directory)) {
    const bytes = readFileSync(join(directory, file)).toString('utf8')
    expect(bytes).not.toMatch(/privateKey|rawToken|rawException|sessionToken|personalToken|token=bad|privateBody|392801|privateTicket|businessProblem|upstreamSecret|person@example|tenant-a/u)
  }
})

it('bounds queries, keeps history beyond the default page and rejects invalid required fields', () => {
  const audit = store()
  for (let i = 0; i < 501; i++) audit.record({ ...event, requestId: 'req-' + i })
  expect(audit.list(owner)).toHaveLength(100)
  expect(audit.list(owner, 900)).toHaveLength(500)
  expect(audit.list(owner, -1)).toEqual([])
  expect(audit.list(owner, 1)[0]?.requestId).toBe('req-500')
  for (const invalid of [{ userId: '' }, { realm: '' }, { requestId: 'token=abc' }, { operation: 'body {}' }, { status: 'unexpected' }]) {
    expect(() => audit.record({ ...event, ...invalid } as SourceAuditEvent)).toThrow()
  }
  expect(() => audit.list({ ...owner, realm: '' })).toThrow()
})

it('fails closed on unavailable storage without failing startup or losing the next attempt', () => {
  const stateDir = temporary()
  const dir = join(stateDir, 'task-source-audit')
  writeFileSync(dir, 'blocked')
  const audit = store(stateDir)
  expect(() => audit.record(event)).toThrow()
  expect(() => audit.list(owner)).toThrow()
  rmSync(dir)
  audit.record(event)
  expect(audit.list(owner)).toHaveLength(1)
})

it.skipIf(process.platform === 'win32')('refuses symbolic links instead of following or rewriting another file', () => {
  const stateDir = temporary()
  const dir = join(stateDir, 'task-source-audit')
  const target = join(stateDir, 'other.sqlite')
  mkdirSync(dir)
  writeFileSync(target, 'unrelated')
  symlinkSync(target, join(dir, 'events.sqlite'))
  const audit = store(stateDir)
  expect(() => audit.record(event)).toThrow()
  expect(readFileSync(target, 'utf8')).toBe('unrelated')
})
