import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { EngineHost } from '../src/engine-host.ts'
import { EngineRegistry } from '../src/registry.ts'
import { SessionAskBroker } from '../src/permission-asks.ts'
import { JsonRpcConnection, memoryTransportPair } from '../src/jsonrpc.ts'
import { ACP_METHODS } from '../src/acp-protocol.ts'

const scope = { realm: 'r', userId: 'u' }
const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })
async function waitFor(check: () => boolean) {
  for (let i = 0; i < 100; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)) }
  throw new Error('Expected native interaction did not arrive')
}
async function fixture(engineId = 'cursor', onNew?: (rpc: JsonRpcConnection) => Promise<unknown>) {
  const cwd = mkdtempSync(join(tmpdir(), 'lumo-native-interactions-'))
  const [client, peer] = memoryTransportPair(), rpc = new JsonRpcConnection(peer, 0), asks = new SessionAskBroker(0)
  rpc.onRequest(ACP_METHODS.initialize, () => ({ protocolVersion: 1 }))
  rpc.onRequest(ACP_METHODS.sessionNew, async () => { await onNew?.(rpc); return { sessionId: 'native' } })
  let invoke!: () => Promise<unknown>, outcome: unknown
  rpc.onRequest(ACP_METHODS.sessionPrompt, async () => { outcome = await invoke(); return { stopReason: 'end_turn' } })
  const registry = new EngineRegistry([{ id: engineId, label: engineId, provider: engineId, protocol: 'acp', commands: [{ bin: '/bin/sh', args: [] }] }], new Set(), { isExecutable: () => true })
  const host = new EngineHost({ registry, asks, connect: () => client })
  cleanups.push(() => { host.closeAll(); rmSync(cwd, { recursive: true, force: true }) })
  const session = await host.createSession({ ...scope, engineId, cwd })
  return {
    host, session, asks, rpc,
    start(method: string, params: unknown) { invoke = () => rpc.request(method, params); expect(host.prompt(session.id, scope, 'fixture').ok).toBe(true) },
    async nextAsk() { await waitFor(() => asks.list(scope, { status: 'pending' }).length === 1); return asks.list(scope, { status: 'pending' })[0]! },
    async result() { await waitFor(() => host.get(session.id, scope)?.state === 'idle'); return outcome },
  }
}

it('bridges Cursor questions to scoped explicit choices', async () => {
  const f = await fixture()
  f.start('cursor/ask_question', { toolCallId: 'q', questions: [{ id: 'db', prompt: 'Which database?', options: [{ id: 'sqlite', label: 'SQLite' }, { id: 'pg', label: 'Postgres' }] }] })
  const ask = await f.nextAsk()
  expect(ask.detail).toContain('Which database?')
  expect(f.asks.answer(ask.id, ask.options![1]!.id, { ...scope, userId: 'other' }).ok).toBe(false)
  f.asks.answer(ask.id, ask.options![1]!.id, scope)
  expect(await f.result()).toEqual({ outcome: { outcome: 'answered', answers: [{ questionId: 'db', selectedOptionIds: ['pg'] }] } })
})

it('collects each Cursor multiple-choice selection without inventing choices', async () => {
  const f = await fixture()
  f.start('cursor/ask_question', { toolCallId: 'q', questions: [{ id: 'q', prompt: 'Features?', allowMultiple: true, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }] })
  let ask = await f.nextAsk(); f.asks.answer(ask.id, 'include', scope)
  ask = await f.nextAsk(); f.asks.answer(ask.id, 'omit', scope)
  expect(await f.result()).toEqual({ outcome: { outcome: 'answered', answers: [{ questionId: 'q', selectedOptionIds: ['a'] }] } })
})

it.each([['approve', 'accepted'], ['reject', 'rejected']])('returns Cursor plan decision %s only after the user answers', async (choice, expected) => {
  const f = await fixture(), plan = `${'Review this step.\n'.repeat(180)}END OF PLAN`
  f.start('cursor/create_plan', { toolCallId: 'plan', name: 'Plan', overview: 'Overview', plan, todos: [] })
  const ask = await f.nextAsk()
  expect(ask.detail).toContain(plan)
  expect(ask.detail).toContain('END OF PLAN')
  expect(f.host.get(f.session.id, scope)?.state).toBe('running')
  f.asks.answer(ask.id, choice, scope)
  expect(await f.result()).toMatchObject({ outcome: { outcome: expected } })
})

it('cancels native interactions with the turn', async () => {
  const f = await fixture()
  f.start('cursor/create_plan', { toolCallId: 'plan', plan: 'Please confirm', todos: [] })
  await f.nextAsk(); f.host.cancel(f.session.id, scope)
  expect(await f.result()).toEqual({ outcome: { outcome: 'cancelled' } })
  expect(f.asks.list(scope, { status: 'pending' })).toHaveLength(0)
})

it('replies to Grok questions with its flat label-keyed wire format', async () => {
  const f = await fixture('grok-build')
  f.start('_x.ai/ask_user_question', { sessionId: 'native', toolCallId: 'q', questions: [{ question: 'Database?', options: [{ label: 'SQLite', description: 'Local storage' }, { label: 'Postgres', description: 'Server' }] }] })
  const ask = await f.nextAsk()
  expect(ask.detail).toContain('Local storage')
  f.asks.answer(ask.id, ask.options![0]!.id, scope)
  expect(await f.result()).toEqual({ outcome: 'accepted', answers: { 'Database?': ['SQLite'] } })
})

it('approves Grok plans only with an explicit answer and validates native session ownership', async () => {
  const f = await fixture('grok-build')
  f.start('_x.ai/exit_plan_mode', { sessionId: 'wrong', toolCallId: 'p', planContent: 'Wrong session' })
  expect(await f.result()).toEqual({ outcome: 'cancelled' })
  expect(f.asks.list(scope)).toHaveLength(0)
  f.start('_x.ai/exit_plan_mode', { sessionId: 'native', toolCallId: 'p', planContent: 'A complete plan' })
  const ask = await f.nextAsk(); f.asks.answer(ask.id, 'approve', scope)
  expect(await f.result()).toEqual({ outcome: 'approved' })
})

it('rejects missing and oversized plans without displaying a truncated approval', async () => {
  const f = await fixture()
  for (const plan of ['', 'x'.repeat(65_537), '计'.repeat(30_000)]) {
    f.start('cursor/create_plan', { toolCallId: 'p', plan })
    expect(await f.result()).toMatchObject({ outcome: { outcome: 'rejected' } })
  }
  expect(f.asks.list(scope)).toHaveLength(0)
})

it('does not replay native interactions during session initialization or recovery', async () => {
  let response: unknown
  const f = await fixture('cursor', async rpc => { response = await rpc.request('cursor/create_plan', { toolCallId: 'p', plan: 'Historical plan' }) })
  expect(response).toEqual({ outcome: { outcome: 'cancelled' } })
  expect(f.asks.list(scope)).toHaveLength(0)
})

it('completes a registered authentication handshake before creating a session', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'lumo-native-auth-')), calls: string[] = []
  const [client, peer] = memoryTransportPair(), rpc = new JsonRpcConnection(peer, 0)
  rpc.onRequest(ACP_METHODS.initialize, () => ({ protocolVersion: 1, authMethods: [{ id: 'native_login', name: 'Native' }] }))
  rpc.onRequest(ACP_METHODS.authenticate, params => { calls.push('authenticate'); expect(params).toEqual({ methodId: 'native_login' }); return {} })
  rpc.onRequest(ACP_METHODS.sessionNew, () => { calls.push('new'); return { sessionId: 'native' } })
  const registry = new EngineRegistry([{ id: 'custom-auth', label: 'Native', provider: 'native', protocol: 'acp', authMethod: 'native_login', commands: [{ bin: '/bin/sh', args: [] }] }], new Set(), { isExecutable: () => true })
  const host = new EngineHost({ registry, asks: new SessionAskBroker(0), connect: () => client })
  cleanups.push(() => { host.closeAll(); rmSync(cwd, { recursive: true, force: true }) })
  await host.createSession({ ...scope, engineId: 'custom-auth', cwd })
  expect(calls).toEqual(['authenticate', 'new'])
})
