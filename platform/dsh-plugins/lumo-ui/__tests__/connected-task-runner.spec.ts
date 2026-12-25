import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { EngineHost } from '../../acp-engines/src/engine-host.ts'
import { EngineRegistry } from '../../acp-engines/src/registry.ts'
import { SessionAskBroker } from '../../acp-engines/src/permission-asks.ts'
import { ToolAskBroker } from '../../dual-plugins/src/asks.ts'
import type { Ask } from '../../../shared/seam-contracts/asks.ts'
import { JsonRpcConnection, memoryTransportPair } from '../../acp-engines/src/jsonrpc.ts'
import { ACP_METHODS } from '../../acp-engines/src/acp-protocol.ts'
import { ProjectWorktrees } from '../../acp-engines/src/project-worktrees.ts'
import { startConnectedTaskRunner, type ConnectedTaskEnvelope, type ConnectedTaskResponse } from '../src/connected-task-runner.ts'
import { connectedTaskProjectScope } from '../src/connected-task-scope.ts'
import type { ConnectedProject } from '../src/connected-projects.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const wait = async (test: () => boolean) => { const end = Date.now() + 10_000; while (!test()) { if (Date.now() > end) throw new Error('runner timeout'); await new Promise(resolve => setTimeout(resolve, 10)) } }
const connectionId = 'a'.repeat(64)
const task: ConnectedTaskEnvelope = { task_id: 'task', run_id: 'run', attempt: 1, worker_id: 'user:remote-user', project_id: 'project', title: 'Implement file', intent: 'Create result.txt', deadline_ms: 0, session_ref: 'remote-session', intent_contract: { objective: 'Create result.txt', constraints: [], acceptance_criteria: ['result exists'], root_objective: 'project outcome', depth: 0 } }

async function fixture(options: { permission?: boolean; hold?: boolean; context?: { skills?: string[]; files?: string[] }; authorityCheckIntervalMs?: number } = {}) {
  const root = mkdtempSync('/tmp/lumo-runner-'), cwd = join(root, 'repo'), socketPath = join(root, 'runner.sock'), stateDir = join(root, 'state')
  mkdirSync(cwd); git(cwd, 'init', '-b', 'main'); git(cwd, 'config', 'user.name', 'Runner Test'); git(cwd, 'config', 'user.email', 'runner@example.invalid')
  writeFileSync(join(cwd, 'README.md'), 'original\n'); git(cwd, 'add', '.'); git(cwd, 'commit', '-m', 'initial')
  writeFileSync(join(cwd, 'AGENTS.md'), 'Shared project practice: REQUIRE_FOCUSED_TESTS.'); git(cwd, 'add', '.'); git(cwd, 'commit', '-m', 'project rules')
  const worktrees = new ProjectWorktrees(), snapshot = await worktrees.inspect(cwd), asks = new SessionAskBroker(0)
  const identity = { realm: 'local', userId: 'local-user', roles: ['admin'] }, scope = { ...identity, projectId: connectedTaskProjectScope(connectionId, 'project') }
  const account = { realm: 'remote', userId: 'remote-user', roles: ['member'], displayName: 'Remote', username: 'remote' }
  const binding: ConnectedProject = { id: 'binding', connectionId, realm: account.realm, userId: account.userId, projectId: task.project_id, projectName: 'Project', repository: 'team/repo', revision: snapshot.baseCommit, workspaceRoot: cwd, snapshot, engineId: 'local-tool', enabled: true, createdAt: '', updatedAt: '' }
  Object.assign(binding, options.context)
  let delegation: Record<string, unknown> = { id: task.task_id, realm: account.realm, project_id: task.project_id, title: task.title, intent: task.intent, intent_contract: task.intent_contract, assignee_worker_id: task.worker_id, state: 'RUNNING' }
  let runs: Record<string, unknown>[] = [{ id: task.run_id, realm: account.realm, task_id: task.task_id, worker_id: task.worker_id, attempt: task.attempt, session_ref: task.session_ref, state: 'RUNNING' }]
  const servers = { verify: vi.fn(async () => ({ id: connectionId, name: 'server', origin: 'https://server.invalid', authenticated: true, account })), forward: vi.fn(async (_identity: unknown, _connection: string, path: string, method = 'GET', body?: Buffer, headers: Record<string, string> = {}) => {
    if (path.endsWith('/trusted-delivery/device-prepare') && method === 'PUT') {
      const input = JSON.parse(body!.toString())
      return { status: 200, body: Buffer.from(JSON.stringify({ contract_digest: 'd'.repeat(64), contract: { version: 1, kind: 'device', realm: account.realm, task_id: task.task_id, run_id: task.run_id, attempt: task.attempt, worker_id: task.worker_id, responsible_user_id: account.userId, session_ref: task.session_ref, execution_context: input.execution_context } })), contentType: 'application/json' }
    }
    if (path.endsWith('/artifacts') && method === 'POST') return { status: 201, body: Buffer.from(JSON.stringify({ id: 'artifact-one', realm: account.realm, task_id: task.task_id, run_id: task.run_id, created_by: account.userId, status: 'ready', name: decodeURIComponent(headers['x-lumo-file-name']!), content_type: headers['content-type'], sha256: createHash('sha256').update(body!).digest('hex'), size_bytes: body!.length })), contentType: 'application/json' }
    return { status: 200, body: Buffer.from(JSON.stringify(path.endsWith('/runs') ? { runs } : delegation)), contentType: 'application/json' }
  }) }
  const projects = { resolve: vi.fn(async () => binding) }, prompts: Array<{ cwd: string; text: string }> = [], modes: string[] = []
  const registry = new EngineRegistry([{ id: 'local-tool', label: 'Local Tool', protocol: 'acp', provider: 'test', commands: [{ bin: '/bin/sh', args: [] }] }], new Set(), { isExecutable: () => true })
  const host = new EngineHost({ registry, asks, recoveryIndexPath: join(root, 'sessions.json'), connect: () => {
    const [client, peer] = memoryTransportPair(), rpc = new JsonRpcConnection(peer, 0), sessionId = randomUUID()
    let directory = '', unblock: (() => void) | undefined
    rpc.onRequest(ACP_METHODS.initialize, () => ({ protocolVersion: 1, agentCapabilities: {} }))
    rpc.onRequest(ACP_METHODS.sessionNew, value => { directory = (value as { cwd: string }).cwd; return { sessionId, modes: { currentModeId: 'auto', availableModes: [{ id: 'auto', name: 'Auto' }, { id: 'default', name: 'Default' }] } } })
    rpc.onRequest('session/set_mode', value => { modes.push((value as { modeId: string }).modeId); return {} })
    rpc.onNotification(ACP_METHODS.sessionCancel, () => unblock?.())
    rpc.onRequest(ACP_METHODS.sessionPrompt, async value => {
      prompts.push({ cwd: directory, text: JSON.stringify(value) })
      if (options.permission) {
        const response = await rpc.request<{ outcome: { outcome: string } }>(ACP_METHODS.requestPermission, { sessionId, toolCall: { toolCallId: 'write', title: 'Write result.txt' }, options: [{ optionId: 'yes', name: 'Allow once', kind: 'allow_once' }] }, 0)
        if (response.outcome.outcome === 'cancelled') return { stopReason: 'cancelled' }
      }
      if (options.hold) { await new Promise<void>(resolve => { unblock = resolve }); return { stopReason: 'cancelled' } }
      writeFileSync(join(directory, 'result.txt'), 'isolated output\n')
      rpc.notify(ACP_METHODS.sessionUpdate, { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Created result.txt in isolated workspace.' } } })
      return { stopReason: 'end_turn' }
    })
    return client
  } })
  const terminate = vi.spyOn(host, 'terminate'), cancel = vi.spyOn(host, 'cancel')
  const skills = { list: vi.fn(async () => ({ skills: [], complete: true })), load: vi.fn(async () => 'APPROVED_SKILL_BODY') }
  const sharedAsks = new ToolAskBroker(0)
  const conversationAsks = { list: vi.fn(async (_scope: unknown, _status?: string): Promise<{ asks: Ask[]; warnings?: string[] }> => ({ asks: sharedAsks.list({ status: 'pending' }) })), answer: vi.fn(async (id: string, value: string, owner: { userId: string }) => sharedAsks.answer(id, value, owner.userId)) }
  const config = { socketPath, connectionId, identity, servers, projects, engines: { host, skills, asks }, conversationAsks, stateDir, worktrees, authorityCheckIntervalMs: options.authorityCheckIntervalMs ?? 30 }
  let runner = await startConnectedTaskRunner(config)
  cleanups.push(async () => { await runner.stop(); host.closeAll(); rmSync(root, { recursive: true, force: true }) })
  const send = (value: unknown = task) => {
    const socket = connect(socketPath), result = new Promise<ConnectedTaskResponse>((resolve, reject) => {
      let buffer = ''; socket.on('data', data => { buffer += data.toString(); if (buffer.includes('\n')) resolve(JSON.parse(buffer) as ConnectedTaskResponse) }); socket.on('error', reject)
    })
    socket.on('connect', () => socket.write(`${JSON.stringify({ type: 'execute_task', command_id: randomUUID(), task: value })}\n`))
    return { socket, result }
  }
  return { root, cwd, socketPath, stateDir, snapshot, scope, account, binding, servers, projects, host, asks, sharedAsks, conversationAsks, prompts, modes, terminate, cancel, send, skills,
    status: () => runner.status(), inspect: () => runner.inspect(task.task_id, task.run_id), answer: (askId: string, value: string, runId = task.run_id) => runner.answer(task.task_id, runId, askId, value), delegation: (patch: Record<string, unknown>) => { delegation = { ...delegation, ...patch } },
    run: (patch: Record<string, unknown>) => { runs = [{ ...runs[0], ...patch }] },
    newer: () => { runs.push({ ...runs[0], id: 'new-run', attempt: 2 }) },
    restart: async () => { await runner.stop(); runner = await startConnectedTaskRunner(config) },
  }
}

it('executes through native approval in a real isolated Git workspace and returns a reviewable patch', async () => {
  const f = await fixture({ permission: true }), request = f.send()
  await wait(() => f.asks.list(f.scope, { status: 'pending' }).length === 1)
  expect(f.prompts).toHaveLength(1); expect(f.modes).toEqual(['default'])
  expect(existsSync(join(f.cwd, 'result.txt'))).toBe(false)
  const ask = f.asks.list(f.scope, { status: 'pending' })[0]!
  expect(f.asks.answer(ask.id, 'yes', { ...f.scope, userId: 'other' }).ok).toBe(false)
  expect(f.asks.answer(ask.id, 'yes', f.scope).ok).toBe(true)
  const result = await request.result
  expect(result.state).toBe('COMPLETED')
  expect(result.output).toMatchObject({ task_id: task.task_id, run_id: task.run_id, project_id: task.project_id, repository: 'team/repo', base_commit: f.snapshot.baseCommit, artifact_id: 'artifact-one',
    trusted_delivery: { contract_digest: 'd'.repeat(64), context_digest: expect.stringMatching(/^[a-f0-9]{64}$/u), effects_state: 'unobserved' },
    artifact: { kind: 'git-patch', files: ['result.txt'], patch: expect.stringContaining('+isolated output') } })
  expect(git(f.cwd, 'status', '--porcelain')).toBe(''); expect(git(f.cwd, 'rev-parse', 'HEAD')).toBe(f.snapshot.baseCommit)
  expect(f.prompts[0]!.cwd).not.toBe(f.cwd); expect(statSync(f.socketPath).mode & 0o777).toBe(0o600)
  expect(f.prompts[0]!.text).toContain('REQUIRE_FOCUSED_TESTS')
  expect(f.servers.verify.mock.calls.length).toBeGreaterThanOrEqual(3)
})

it('freezes delivery identity before tool execution and stops on an ambiguous or mismatched preparation', async () => {
  const f = await fixture(), original = f.servers.forward.getMockImplementation()!
  f.servers.forward.mockImplementation(async (...args) => {
    if (args[2].endsWith('/trusted-delivery/device-prepare')) {
      expect(f.prompts).toHaveLength(0)
      expect(JSON.parse(args[4]!.toString())).toMatchObject({ command_id: expect.any(String), session_ref: task.session_ref, execution_context: { engine: 'local-tool', capabilities: ['workspace:read', 'workspace:write', 'native:tools'] } })
      const response = await original(...args), data = JSON.parse(response.body.toString())
      data.contract.attempt = 2
      return { ...response, body: Buffer.from(JSON.stringify(data)) }
    }
    return original(...args)
  })
  expect((await f.send().result).state).toBe('FAILED')
  expect(f.prompts).toHaveLength(0)
  expect(f.servers.forward.mock.calls.filter(args => args[2].endsWith('/artifacts'))).toHaveLength(0)
})

it.each([
  ['worker', (f: Awaited<ReturnType<typeof fixture>>) => f.run({ worker_id: 'user:other' })],
  ['session', (f: Awaited<ReturnType<typeof fixture>>) => f.run({ session_ref: 'other' })],
  ['realm', (f: Awaited<ReturnType<typeof fixture>>) => f.delegation({ realm: 'other' })],
  ['intent', (f: Awaited<ReturnType<typeof fixture>>) => f.delegation({ intent: 'different' })],
  ['contract', (f: Awaited<ReturnType<typeof fixture>>) => f.delegation({ intent_contract: {} })],
  ['cancelled', (f: Awaited<ReturnType<typeof fixture>>) => f.run({ state: 'CANCELLING' })],
  ['superseded', (f: Awaited<ReturnType<typeof fixture>>) => f.newer()],
] as const)('rejects changed server %s before preparing a local project or model call', async (_name, mutate) => {
  const f = await fixture(); mutate(f)
  expect((await f.send().result).state).toBe('FAILED')
  expect(f.projects.resolve).not.toHaveBeenCalled(); expect(f.prompts).toHaveLength(0)
})

it('loads only locally bound skills and reference files into the shared project context', async () => {
  const f = await fixture({ context: { skills: ['review'], files: ['README.md'] } })
  const result = await f.send().result
  expect(result.state).toBe('COMPLETED')
  expect(f.skills.load).toHaveBeenCalledWith(['review'], f.prompts[0]!.cwd, expect.any(AbortSignal))
  expect(f.prompts[0]!.text).toContain('APPROVED_SKILL_BODY')
  expect(JSON.parse(f.prompts[0]!.text).prompt).toContainEqual({ type: 'resource_link', name: 'README.md', uri: expect.stringContaining('/task/README.md') })
  expect(result.output).toMatchObject({ context_digest: expect.stringMatching(/^[a-f0-9]{64}$/u), project_rules_digest: expect.stringMatching(/^[a-f0-9]{64}$/u) })
})

it('rejects remote path, model and shell selectors', async () => {
  const f = await fixture()
  for (const field of ['cwd', 'model', 'shell', 'engineId']) expect((await f.send({ ...task, [field]: '/tmp/untrusted' }).result).state).toBe('FAILED')
  expect(f.projects.resolve).not.toHaveBeenCalled(); expect(f.prompts).toHaveLength(0)
})

it('cancels and terminates the native engine on socket EOF and preserves a cancellation receipt', async () => {
  const f = await fixture({ permission: true }), running = f.send()
  void running.result.catch(() => {})
  await wait(() => f.asks.list(f.scope, { status: 'pending' }).length === 1)
  running.socket.destroy()
  await wait(() => f.status().active === 0)
  expect(f.cancel).toHaveBeenCalled(); expect(f.terminate).toHaveBeenCalled()
  expect(f.asks.list(f.scope, { status: 'pending' })).toHaveLength(0)
  expect((await f.send().result).state).toBe('CANCELLED'); expect(f.prompts).toHaveLength(1)
})

it('replays an immutable result after restart without invoking the engine again', async () => {
  const f = await fixture(), result = await f.send().result
  await f.restart()
  expect(await f.send().result).toEqual(result); expect(f.prompts).toHaveLength(1)
})

it('returns the saved receipt after the server accepted the same completed attempt', async () => {
  const f = await fixture(), result = await f.send().result
  f.delegation({ state: 'COMPLETED' }); f.run({ state: 'COMPLETED' }); await f.restart()
  expect(await f.send().result).toEqual(result); expect(f.prompts).toHaveLength(1)
  f.newer(); expect((await f.send().result).state).toBe('FAILED'); expect(f.prompts).toHaveLength(1)
})

it.each(['superseded', 'permission', 'offline'] as const)('stops an ongoing native turn when authority becomes %s', async reason => {
  const f = await fixture({ permission: true }), running = f.send()
  await wait(() => f.asks.list(f.scope, { status: 'pending' }).length === 1)
  if (reason === 'superseded') f.newer()
  else if (reason === 'permission') f.projects.resolve.mockRejectedValue(new Error('Local execution permission revoked'))
  else f.servers.verify.mockRejectedValue(new Error('Server unreachable'))
  const result = await running.result
  expect(result.state).toBe('CANCELLED'); expect(f.terminate).toHaveBeenCalled()
  expect(f.asks.list(f.scope, { status: 'pending' })).toHaveLength(0)
  expect(existsSync(join(f.cwd, 'result.txt'))).toBe(false)
})

it('joins exact duplicate requests once and cancels both if either command socket disconnects', async () => {
  const f = await fixture({ permission: true }), first = f.send()
  void first.result.catch(() => {})
  await wait(() => f.asks.list(f.scope, { status: 'pending' }).length === 1)
  const second = f.send(); await new Promise(resolve => setTimeout(resolve, 30)); first.socket.destroy()
  expect((await second.result).state).toBe('CANCELLED'); expect(f.prompts).toHaveLength(1)
})

it('refuses to replay an unfinished durable start after restart', async () => {
  const f = await fixture(); expect((await f.send().result).state).toBe('COMPLETED')
  const namespace = createHash('sha256').update(JSON.stringify(['local', 'local-user', connectionId])).digest('hex'), directory = join(f.stateDir, namespace)
  const receipt = readdirSync(directory).find(name => name.endsWith('.result.json'))!
  unlinkSync(join(directory, receipt)); await f.restart()
  const outcome = await f.send().result
  expect(outcome.state).toBe('FAILED'); expect(outcome.summary).toContain('未自动重放'); expect(f.prompts).toHaveLength(1)
  expect(readFileSync(join(f.prompts[0]!.cwd, 'result.txt'), 'utf8')).toBe('isolated output\n')
})

it('rejects expired task deadlines without invoking the engine', async () => {
  const f = await fixture(), outcome = await f.send({ ...task, deadline_ms: Date.now() - 1000 }).result
  expect(outcome.state).not.toBe('COMPLETED'); expect(f.prompts).toHaveLength(0)
})

it('exposes the exact local task session and answers native approval only under current task authority', async () => {
  const f = await fixture({ permission: true }), running = f.send()
  await wait(() => f.asks.list(f.scope, { status: 'pending' }).length === 1)
  await new Promise<void>((resolve, reject) => {
    const probe = connect(f.socketPath)
    probe.once('connect', () => probe.end()); probe.once('close', () => resolve()); probe.once('error', reject)
  })
  expect(f.status().active).toBe(1); expect(f.cancel).not.toHaveBeenCalled()
  const view = await f.inspect()
  expect(view).toMatchObject({ taskId: 'task', runId: 'run', projectId: 'project', phase: 'running', engineId: 'local-tool', asks: [{ status: 'pending' }] })
  expect(view?.sessionId).toBe(f.asks.list(f.scope)[0]!.source.session_ref)
  const askId = view!.asks[0]!.id
  await expect(f.answer(askId, 'yes', 'other-run')).rejects.toThrow()
  expect(f.asks.get(askId, f.scope)?.status).toBe('pending')
  expect(await f.answer(askId, 'yes')).toMatchObject({ ok: true })
  expect((await running.result).state).toBe('COMPLETED')
  expect(await f.inspect()).toMatchObject({ phase: 'completed', asks: [], result: { state: 'COMPLETED' } })
  await f.restart()
  expect(await f.inspect()).toMatchObject({ phase: 'completed', sessionId: view!.sessionId })
  f.newer()
  await expect(f.inspect()).rejects.toThrow('授权已变化')
})

it('does not approve a native tool after local project execution permission is revoked', async () => {
  const f = await fixture({ permission: true }), running = f.send()
  await wait(() => f.asks.list(f.scope, { status: 'pending' }).length === 1)
  const askId = f.asks.list(f.scope, { status: 'pending' })[0]!.id
  f.projects.resolve.mockRejectedValue(new Error('Local execution permission revoked'))
  await expect(f.answer(askId, 'yes')).rejects.toThrow('revoked')
  expect((await running.result).state).toBe('CANCELLED')
  expect(existsSync(join(f.cwd, 'result.txt'))).toBe(false)
})

it('binds shared tool approvals to the exact connected task scope and session', async () => {
  const f = await fixture({ permission: true }), running = f.send()
  await wait(() => f.asks.list(f.scope, { status: 'pending' }).length === 1)
  const sessionRef = f.asks.list(f.scope)[0]!.source.session_ref!
  const request = { ...f.scope, sessionRef, pluginId: 'project-memory', tool: 'project_memory_propose', action: 'knowledge:write', risk: 'medium', decisionId: 'test' }
  const valid = f.sharedAsks.request(request)
  const foreign = [
    { realm: 'other' }, { userId: 'other' }, { projectId: connectedTaskProjectScope('b'.repeat(64), 'project') }, { sessionRef: 'other-session' },
  ].map(change => f.sharedAsks.request({ ...request, ...change }).ask)
  const view = await f.inspect()
  expect(view!.asks.map(ask => ask.id)).toEqual([f.asks.list(f.scope)[0]!.id, valid.ask.id])
  expect(f.conversationAsks.list).toHaveBeenLastCalledWith(view!.sessionScope, 'pending')
  for (const ask of foreign) await expect(f.answer(ask.id, 'approve_once')).rejects.toThrow('当前任务没有此')
  await expect(f.answer(valid.ask.id, 'invented')).rejects.toThrow('选项')
  expect(f.conversationAsks.answer).not.toHaveBeenCalled()
  await expect(f.answer(valid.ask.id, 'approve_once')).resolves.toEqual({ ok: true })
  expect(await valid.outcome).toBe('once')
  expect(f.conversationAsks.answer).toHaveBeenLastCalledWith(valid.ask.id, 'approve_once', view!.sessionScope)
  await expect(f.answer(valid.ask.id, 'approve_once')).rejects.toThrow('当前任务没有此')
  await f.answer(f.asks.list(f.scope)[0]!.id, 'yes')
  expect((await running.result).state).toBe('COMPLETED')
})

it('keeps native approvals available with a warning when shared approval lookup fails', async () => {
  const f = await fixture({ permission: true }), running = f.send()
  await wait(() => f.asks.list(f.scope, { status: 'pending' }).length === 1)
  f.conversationAsks.list.mockRejectedValue(new Error('Unavailable'))
  expect(await f.inspect()).toMatchObject({ asks: [{ id: f.asks.list(f.scope)[0]!.id }], warnings: ['共享工具审批暂时不可用，请刷新重试'] })
  await f.answer(f.asks.list(f.scope)[0]!.id, 'yes')
  expect((await running.result).state).toBe('COMPLETED')
})

it('drops pending shared approvals when project permission changes during lookup', async () => {
  const f = await fixture({ permission: true }), running = f.send()
  await wait(() => f.asks.list(f.scope, { status: 'pending' }).length === 1)
  const sessionRef = f.asks.list(f.scope)[0]!.source.session_ref!
  const pending = f.sharedAsks.request({ ...f.scope, sessionRef, pluginId: 'project-memory', tool: 'project_memory_propose', action: 'knowledge:write', risk: 'medium', decisionId: 'test' })
  f.conversationAsks.list.mockImplementation(async () => {
    f.projects.resolve.mockRejectedValue(new Error('Local execution permission revoked'))
    return { asks: [pending.ask] }
  })
  await expect(f.answer(pending.ask.id, 'approve_once')).rejects.toThrow('revoked')
  expect(f.conversationAsks.answer).not.toHaveBeenCalled()
  expect((await running.result).state).toBe('CANCELLED')
})

it('refuses native approval when binding is revoked during the final remote task check', async () => {
  const f = await fixture({ permission: true, authorityCheckIntervalMs: 10_000 }), running = f.send()
  await wait(() => f.asks.list(f.scope, { status: 'pending' }).length === 1)
  const ask = f.asks.list(f.scope)[0]!
  const connection = await f.servers.verify(), nativeAnswer = vi.spyOn(f.asks, 'answer')
  let checks = 0
  f.servers.verify.mockImplementation(async () => {
    if (++checks === 3) f.projects.resolve.mockRejectedValue(new Error('Binding revoked during final remote check'))
    return connection
  })
  await expect(f.answer(ask.id, 'yes')).rejects.toThrow('revoked during final')
  expect(checks).toBe(3); expect(nativeAnswer).not.toHaveBeenCalled()
  expect(f.asks.get(ask.id, f.scope)?.status).toBe('pending')
  f.asks.cancelSession(ask.source.session_ref!)
  expect((await running.result).state).not.toBe('COMPLETED')
})
