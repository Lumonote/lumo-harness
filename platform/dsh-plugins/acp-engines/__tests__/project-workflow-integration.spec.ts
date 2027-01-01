import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EngineHost } from '../src/engine-host.ts'
import { EngineRegistry } from '../src/registry.ts'
import { SessionAskBroker } from '../src/permission-asks.ts'
import { JsonRpcConnection, memoryTransportPair } from '../src/jsonrpc.ts'
import { ACP_METHODS } from '../src/acp-protocol.ts'
import { RoleRooms } from '../src/role-rooms.ts'
import { RoleRoomStore } from '../src/role-room-store.ts'
import { decodeProjectWorkflow, type ProjectTaskInput, type ProjectWorkflowInput } from '../src/project-workflow-model.ts'

const scope = { realm: 'local', userId: 'developer', projectId: 'project' }
const cleanup: Array<() => void> = []
afterEach(() => cleanup.splice(0).reverse().forEach(fn => fn()))
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
// Real Git processes compete for disk and CPU with the local Docker stack.
// Bound each phase separately and report the last state on an actual stall.
const wait = async (predicate: () => boolean, progress = () => 'condition not met') => {
  const started = performance.now()
  while (!predicate()) {
    const elapsed = performance.now() - started
    if (elapsed >= 45_000) throw new Error(`workflow timeout after ${Math.round(elapsed)}ms: ${progress()}`)
    await new Promise(resolve => setTimeout(resolve, elapsed < 500 ? 10 : 50))
  }
}
const tasks: ProjectTaskInput[] = [
  { id: 'alpha', title: 'Alpha', instruction: 'IMPLEMENT_ALPHA', dependsOn: [], capabilities: ['frontend'], acceptanceCriteria: ['alpha.txt exists'] },
  { id: 'beta', title: 'Beta', instruction: 'IMPLEMENT_BETA', dependsOn: [], capabilities: ['backend'], acceptanceCriteria: ['beta.txt exists'] },
]
type FixturePrompt = { cwd: string; text: string; engine: string }
function fixture(options: {
  review?: string; failCheck?: boolean; suggest?: ProjectTaskInput[]; permission?: boolean; hold?: boolean; dependency?: boolean
  conflict?: boolean; initialMode?: 'auto' | 'plan'; roleSkills?: boolean; expectParallel?: boolean
  respond?: (prompt: FixturePrompt) => string | undefined
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'lumo-project-flow-')), cwd = join(root, 'project')
  mkdirSync(cwd)
  git(cwd, 'init', '-b', 'main'); git(cwd, 'config', 'user.name', 'Workflow Test'); git(cwd, 'config', 'user.email', 'workflow@example.invalid')
  writeFileSync(join(cwd, 'AGENTS.md'), 'Use the exact shared rule: PROJECT_RULE_2026.')
  writeFileSync(join(cwd, 'README.md'), 'initial\n'); git(cwd, 'add', '.'); git(cwd, 'commit', '-m', 'initial')
  const base = git(cwd, 'rev-parse', 'HEAD'), prompts: FixturePrompt[] = []
  const asks = new SessionAskBroker(0), active = new Set<string>(), modeChanges: string[] = []; let peak = 0
  const registry = new EngineRegistry(['tool-a', 'tool-b', 'tool-c'].map(id => ({ id, label: id, protocol: 'acp' as const, provider: id, commands: [{ bin: '/bin/sh', args: [] }] })), new Set(), { isExecutable: () => true })
  const host = new EngineHost({ registry, asks, recoveryIndexPath: join(root, 'sessions.json'), connect: engine => {
    const [client, peer] = memoryTransportPair(), rpc = new JsonRpcConnection(peer, 0), id = randomUUID()
    let currentCwd = '', currentMode: string = options.initialMode ?? 'default', unblock: (() => void) | undefined
    rpc.onRequest(ACP_METHODS.initialize, () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }))
    rpc.onRequest(ACP_METHODS.sessionNew, value => { currentCwd = (value as { cwd: string }).cwd; return { sessionId: id, ...(options.initialMode ? { modes: { currentModeId: currentMode, availableModes: [{ id: 'auto', name: 'Auto' }, { id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] } } : {}) } })
    rpc.onRequest('session/set_mode', value => { currentMode = (value as { modeId: string }).modeId; modeChanges.push(currentMode); return {} })
    rpc.onNotification(ACP_METHODS.sessionCancel, () => unblock?.())
    rpc.onRequest(ACP_METHODS.sessionPrompt, async value => {
      const text = (value as { prompt: Array<{ text: string }> }).prompt.map(b => b.text ?? '').join('\n')
      const prompt = { cwd: currentCwd, text, engine: engine.definition.id }
      prompts.push(prompt)
      expect(currentMode).toBe(options.initialMode === 'plan' ? 'plan' : 'default')
      let reply: string
      const response = options.respond?.(prompt)
      if (response !== undefined) reply = response
      else if (text.includes('独立评审成员')) reply = options.review ?? JSON.stringify({ verdict: 'approved', summary: 'Checked actual files and command evidence', findings: [] })
      else if (text.includes('规划') && !text.includes('本任务：')) reply = JSON.stringify({ tasks: options.suggest ?? tasks })
      else {
        active.add(id); peak = Math.max(peak, active.size)
        if (options.permission) {
          const permission = await rpc.request<{ outcome: { outcome: string } }>(ACP_METHODS.requestPermission, { sessionId: id, toolCall: { toolCallId: id, title: '实现项目任务' }, options: [{ optionId: 'yes', name: '允许一次', kind: 'allow_once' }] }, 0)
          if (permission.outcome.outcome === 'cancelled') { active.delete(id); return { stopReason: 'cancelled' } }
        }
        if (options.hold) { await new Promise<void>(r => { unblock = r }); active.delete(id); return { stopReason: 'cancelled' } }
        // Wait for the second independent task to enter, even if Git takes more than 40 ms
        // to prepare its checkout. A serialized runner still fails the concurrency check.
        if (options.expectParallel) await wait(() => peak === 2, () => 'concurrent tasks: ' + peak)
        else await new Promise(r => setTimeout(r, 40))
        const alpha = text.includes('本任务：Alpha')
        if (options.dependency && !alpha) expect(readFileSync(join(currentCwd, 'alpha.txt'), 'utf8')).toBe('alpha\n')
        writeFileSync(join(currentCwd, options.conflict ? 'README.md' : alpha ? 'alpha.txt' : 'beta.txt'), alpha ? 'alpha\n' : 'beta\n')
        reply = 'Actual implementation finished. Claimed tests passed (not evidence).'; active.delete(id)
      }
      rpc.notify(ACP_METHODS.sessionUpdate, { sessionId: id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } })
      return { stopReason: 'end_turn' }
    })
    return client
  } })
  const skills = { list: async () => ({ skills: [], complete: true }), load: async (names: string[]) => `ROLE_SKILL:${names.join(',')}` }
  const file = join(root, 'rooms.json'), store = new RoleRoomStore(file), rooms = new RoleRooms(host, store, undefined, skills)
  rooms.create({ id: 'room', name: 'Project Team', cwd, coordinatorId: 'reviewer', roles: [
    { id: 'front', name: 'Frontend', engineId: 'tool-a', instruction: 'Implement frontend', capabilities: ['frontend'], ...(options.roleSkills ? { skills: ['frontend-design'] } : {}) },
    { id: 'back', name: 'Backend', engineId: 'tool-b', instruction: 'Implement backend', capabilities: ['backend'], ...(options.roleSkills ? { skills: ['backend-testing'] } : {}) },
    { id: 'reviewer', name: 'Reviewer', engineId: 'tool-c', instruction: 'Plan and review', capabilities: ['planning', 'review'], ...(options.roleSkills ? { skills: ['review'] } : {}) },
  ] }, scope)
  const input: ProjectWorkflowInput & { action: string } = { action: 'prepare', id: randomUUID(), goal: 'Implement two independently verifiable files', tasks: structuredClone(tasks), reviewerId: 'reviewer', maxParallel: 2,
    checks: [{ id: 'files', command: process.execPath, args: ['-e', options.failCheck ? `process.exit(require('node:fs').existsSync(${JSON.stringify(join(root, 'allow-validation'))})?0:7)` : "const fs=require('node:fs');for(const n of ['alpha','beta'])if(fs.readFileSync(n+'.txt','utf8')!==n+'\\n')process.exit(2)"] }] }
  if (options.dependency) input.tasks![1]!.dependsOn = ['alpha']
  cleanup.push(() => { rooms.dispose(); host.closeAll(); rmSync(root, { recursive: true, force: true }) })
  const current = () => rooms.view('room', scope).workflows!.at(-1)!
  const prepare = () => rooms.workflow('room', input, scope)
  const action = (action: string) => rooms.workflow('room', { action, runId: input.id }, scope)
  const finish = async () => {
    await wait(() => !rooms.view('room', scope).busy, () => `state=${current()?.state}, prompts=${prompts.length}`)
    return current()
  }
  return { root, cwd, base, rooms, host, asks, store, file, prompts, modeChanges, input, current, prepare, action, finish, peak: () => peak }
}

describe('project practice in real isolated repositories (model transport fixture)', { timeout: 60_000 }, () => {
  it('locks local execution before handoff, survives restart and fences conflicting destinations', async () => {
    const f=fixture();await f.prepare()
    const draft=f.current(), target={realm:'r',user:'u',project:'p',connection:''}
    const submit={action:'handoff',runId:draft.id,expected:draft.updatedAt,handoff:{...target,payload:'{"title":"release"}'}}
    await expect(f.rooms.workflow('room',{...submit,expected:'stale'},scope)).rejects.toThrow('变化')
    await f.rooms.workflow('room',submit,scope)
    await expect(f.action('run')).rejects.toThrow('项目管理')
    const restarted=new RoleRooms(f.host,new RoleRoomStore(f.file))
    try {
      await expect(restarted.workflow('room',{...submit,handoff:{...target,project:'other',plan:'p2'}},scope)).rejects.toThrow('更换')
      await restarted.workflow('room',{...submit,handoff:{...target,plan:'plan-1'}},scope)
      expect(restarted.view('room',scope).workflows![0]?.handoff).toEqual({...target,plan:'plan-1'})
      expect(f.prompts).toHaveLength(0)
    } finally {restarted.dispose()}
  })
  it('loads each saved expert Skill into planning, implementation and independent review', async () => {
    const f = fixture({ roleSkills: true }); await f.prepare(); await f.action('suggest')
    expect((await f.finish()).state).toBe('draft')
    expect(f.prompts[0]!.text).toContain('ROLE_SKILL:review')
    await f.action('run'); expect((await f.finish()).state).toBe('ready')
    const frontend = f.prompts.find(prompt => prompt.engine === 'tool-a')!, backend = f.prompts.find(prompt => prompt.engine === 'tool-b')!
    expect(frontend.text).toContain('ROLE_SKILL:frontend-design'); expect(frontend.text).not.toContain('ROLE_SKILL:backend-testing')
    expect(backend.text).toContain('ROLE_SKILL:backend-testing'); expect(backend.text).not.toContain('ROLE_SKILL:frontend-design')
    expect(f.prompts.at(-1)!.text).toContain('ROLE_SKILL:review')
  })
  it('accepts one final fenced review after commentary while preserving the full reply', async () => {
    const review = 'Actual files were checked.\n\n```json\n' + JSON.stringify({ verdict: 'approved', summary: 'Verified actual content', findings: [] }) + '\n```'
    const f = fixture({ review }); await f.prepare(); await f.action('run'); const run = await f.finish()
    expect(run.error).toBeUndefined(); expect(run.state).toBe('ready')
    expect(run.reviewReply).toBe(review); expect(run.review?.verdict).toBe('approved')
  })
  it('rejects ambiguous review JSON instead of choosing an approval', async () => {
    const review = '```json\n' + JSON.stringify({ verdict: 'changes_requested', summary: 'Missing coverage', findings: ['Add coverage'] }) + '\n```\n```json\n' + JSON.stringify({ verdict: 'approved', summary: 'Approved', findings: [] }) + '\n```'
    const f = fixture({ review }); await f.prepare(); await f.action('run'); const run = await f.finish()
    expect(run.state).toBe('failed'); expect(run.review).toBeUndefined()
    await expect(f.action('merge')).rejects.toThrow('通过')
  })
  it('selects the advertised native manual approval mode before any workflow prompt', async () => {
    const f = fixture({ initialMode: 'auto', permission: true }); await f.prepare(); await f.action('run')
    await wait(() => f.asks.list(scope, { status: 'pending' }).length === 2)
    f.asks.list(scope, { status: 'pending' }).forEach(ask => f.asks.answer(ask.id, 'yes', scope))
    expect((await f.finish()).state).toBe('ready')
    expect(f.prompts).toHaveLength(3)
    expect(f.modeChanges).toEqual(['default', 'default', 'default'])
  })
  it('preserves the native planning mode without enabling write permissions', async () => {
    const f = fixture({ initialMode: 'plan' }); await f.prepare(); await f.action('suggest')
    expect((await f.finish()).state).toBe('draft')
    expect(f.current().error).toBeUndefined()
    expect(f.prompts).toHaveLength(1)
    expect(f.modeChanges).toEqual([])
    expect(git(f.cwd, 'status', '--porcelain')).toBe('')
  })
  it('keeps the original draft runnable when an AI plan is invalid', async () => {
    const f = fixture({ suggest: [] }); await f.prepare(); await f.action('suggest')
    const draft = await f.finish()
    expect(draft.state).toBe('draft'); expect(draft.error).toBeTruthy()
    expect(draft.tasks.every(task => task.state === 'pending')).toBe(true)
    await f.action('run'); expect((await f.finish()).state).toBe('ready')
  })
  it('retains a recoverable record if saving the successful merge receipt fails', async () => {
    const f = fixture(); await f.prepare(); await f.action('run'); const run = await f.finish()
    const originalPut = f.store.put.bind(f.store)
    let rejected = false
    const save = vi.spyOn(f.store, 'put').mockImplementation(room => {
      if (!rejected && room.workflows?.at(-1)?.state === 'merged') { rejected = true; throw new Error('fixture storage unavailable') }
      originalPut(room)
    })
    await f.action('merge'); const interrupted = await f.finish()
    expect(interrupted.state).toBe('failed'); expect(interrupted.mergedAt).toBeUndefined()
    expect(git(f.cwd, 'rev-parse', 'HEAD')).toBe(run.commit)
    expect(new RoleRoomStore(f.file).get('room')?.workflows?.[0]?.state).toBe('failed')
    save.mockRestore()
    const prompts = f.prompts.length
    await f.action('reconcile'); expect((await f.finish()).state).toBe('merged')
    expect(f.prompts).toHaveLength(prompts)
  })
  it('runs independent tasks, real checks and separate review; only explicit merge changes the source checkout', async () => {
    const f = fixture({ expectParallel: true }); await f.prepare(); await f.action('run'); const run = await f.finish()
    expect(run.error).toBeUndefined(); expect(run.state).toBe('ready'); expect(f.peak()).toBe(2)
    expect(run.tasks.map(t => t.roleId)).toEqual(['front', 'back'])
    expect(run.tasks.every(t => t.changes?.files.length === 1 && t.changes.head !== f.base)).toBe(true)
    expect(run.results).toMatchObject([{ state: 'passed', exitCode: 0, commit: run.commit }]); expect(run.review?.commit).toBe(run.commit)
    expect(f.prompts.every(p => p.cwd !== f.cwd && p.text.includes('PROJECT_RULE_2026'))).toBe(true)
    for (const task of run.tasks) expect(f.rooms.sessionOwner(task.sessionId!, scope)?.id).toBe('room')
    expect(new RoleRoomStore(f.file).get('room')?.workflows?.[0]?.review).toEqual(run.review)
    expect(git(f.cwd, 'rev-parse', 'HEAD')).toBe(f.base); expect(git(f.cwd, 'status', '--porcelain')).toBe('')
    await f.action('merge'); expect((await f.finish()).state).toBe('merged')
    expect(readFileSync(join(f.cwd, 'alpha.txt'), 'utf8')).toBe('alpha\n'); expect(git(f.cwd, 'rev-parse', 'HEAD')).toBe(run.commit)
    await f.action('merge'); expect(f.current().state).toBe('merged')
  })
  it('passes actual dependency commits to downstream workspaces', async () => {
    const f = fixture({ dependency: true }); await f.prepare(); await f.action('run'); const run = await f.finish()
    expect(run.error).toBeUndefined(); expect(run.state).toBe('ready'); expect(f.peak()).toBe(1)
    expect(readFileSync(join(run.tasks[1]!.workspace!.path, 'alpha.txt'), 'utf8')).toBe('alpha\n')
  })
  it('does not accept a model claim when the real validation command fails', async () => {
    const f = fixture({ failCheck: true }); await f.prepare(); await f.action('run'); const run = await f.finish()
    expect(run.state).toBe('failed'); expect(run.results[0]).toMatchObject({ state: 'failed', exitCode: 7 })
    expect(run.review).toBeUndefined(); await expect(f.action('merge')).rejects.toThrow('通过')
    expect(git(f.cwd, 'rev-parse', 'HEAD')).toBe(f.base)
  })
  it('keeps conflicting task changes and never touches the original checkout', async () => {
    const f = fixture({ conflict: true }); await f.prepare(); await f.action('run'); const run = await f.finish()
    expect(run.state).toBe('failed'); expect(run.conflicts).toContain('README.md'); expect(run.integration?.path).toBeTruthy()
    expect(git(f.cwd, 'rev-parse', 'HEAD')).toBe(f.base); expect(readFileSync(join(f.cwd, 'README.md'), 'utf8')).toBe('initial\n')
  })
  it('refuses stale rule snapshots before invoking engines and preserves unrelated local edits', async () => {
    const f = fixture(); await f.prepare(); writeFileSync(join(f.cwd, 'AGENTS.md'), 'changed rules')
    await f.action('run'); expect((await f.finish()).state).toBe('failed'); expect(f.prompts).toHaveLength(0)
    expect(readFileSync(join(f.cwd, 'AGENTS.md'), 'utf8')).toBe('changed rules')
  })
  it('keeps the prepared request idempotent and scopes every operation to its owner', async () => {
    const f = fixture(); await f.prepare(); await f.prepare(); expect(f.rooms.view('room', scope).workflows).toHaveLength(1)
    await expect(f.rooms.workflow('room', { ...f.input, goal: 'different' }, scope)).rejects.toThrow('不同配置')
    await expect(f.rooms.workflow('room', { action: 'run', runId: f.input.id }, { ...scope, userId: 'other' })).rejects.toThrow('不存在')
    await f.action('run'); await f.finish(); const count = f.prompts.length; await f.action('run'); expect(f.prompts).toHaveLength(count)
  })
  it('records a negative independent review and blocks integration', async () => {
    const f = fixture({ review: JSON.stringify({ verdict: 'changes_requested', summary: 'Missing requirement', findings: ['Add coverage'] }) })
    await f.prepare(); await f.action('run'); const run = await f.finish()
    expect(run.state).toBe('failed'); expect(run.review?.findings).toEqual(['Add coverage']); await expect(f.action('merge')).rejects.toThrow('通过')
  })
  it('reruns validation on retained changes without replaying implementation and retains earlier evidence', async () => {
    const f = fixture({ failCheck: true }); await f.prepare(); await f.action('run'); const failed = await f.finish()
    writeFileSync(join(f.root, 'allow-validation'), 'ready')
    const implementationCalls = f.prompts.filter(p => p.text.includes('本任务：')).length
    await f.action('validate'); const run = await f.finish()
    expect(run.error).toBeUndefined(); expect(run.state).toBe('ready')
    expect(run.previousEvidence?.[0]?.results[0]?.exitCode).toBe(7)
    expect(run.results[0]).toMatchObject({ exitCode: 0, state: 'passed', commit: failed.commit })
    expect(f.prompts.filter(p => p.text.includes('本任务：'))).toHaveLength(implementationCalls)
  })
  it('reconciles a persisted merge interruption without sending any new engine request', async () => {
    const f = fixture(); await f.prepare(); await f.action('run'); await f.finish(); await f.action('merge'); await f.finish()
    const stored = f.store.get('room')!, count = f.prompts.length
    stored.workflows![0]!.state = 'merging'; delete stored.workflows![0]!.mergedAt; f.store.put(stored)
    const rooms = new RoleRooms(f.host, new RoleRoomStore(f.file))
    expect(rooms.view('room', scope).workflows![0]!.state).toBe('interrupted')
    await rooms.workflow('room', { action: 'reconcile', runId: f.input.id }, scope)
    await wait(() => !rooms.view('room', scope).busy)
    expect(rooms.view('room', scope).workflows![0]!.error).toBeUndefined()
    expect(rooms.view('room', scope).workflows![0]!.state).toBe('merged'); expect(f.prompts).toHaveLength(count)
    rooms.dispose()
  })
  it('keeps retired planning sessions owned by their group', async () => {
    const f = fixture(); await f.prepare(); await f.action('suggest'); const first = (await f.finish()).plannerSessionId!
    await f.action('suggest'); const run = await f.finish()
    expect(run.plannerSessionId).not.toBe(first); expect(run.sessionHistory).toContain(first)
    expect(f.rooms.sessionOwner(first, scope)?.id).toBe('room')
  })
  it('uses a real coordinator session for suggestions then returns an editable draft', async () => {
    const f = fixture(); delete f.input.tasks; await f.prepare(); expect(f.current().tasks).toHaveLength(1)
    await f.action('suggest'); const run = await f.finish()
    expect(run.error).toBeUndefined(); expect(run.state).toBe('draft'); expect(run.tasks).toHaveLength(2); expect(run.plannerSessionId).toBeTruthy()
    expect(git(f.cwd, 'rev-parse', 'HEAD')).toBe(f.base)
  })
  it('plans with declared custom capabilities and sends updated concise duties to the actual session prompt', async () => {
    const proposed = [{ ...tasks[0]!, capabilities: ['数据分析'] }], f = fixture({ suggest: proposed })
    const instruction = '先核对原始数据，再交付可复现结论与证据。'
    f.input.checks = [{ id: 'alpha', command: process.execPath, args: ['-e', "if(require('node:fs').readFileSync('alpha.txt','utf8')!=='alpha\\n')process.exit(2)"] }]
    await f.rooms.workflow('room', { action: 'roles', roles: f.rooms.view('room', scope).roles.map(role => ({ id: role.id, instruction: role.id === 'front' ? instruction : role.instruction, capabilities: role.id === 'front' ? ['数据分析'] : role.capabilities })) }, scope)
    await f.prepare(); await f.action('suggest')
    const planned = await f.finish()
    expect(planned.error).toBeUndefined()
    expect(planned.tasks).toEqual([expect.objectContaining({ roleId: 'front', capabilities: ['数据分析'] })])
    expect(f.prompts[0]!.text).toContain('数据分析')
    await f.action('run'); expect((await f.finish()).state).toBe('ready')
    const implementation = f.prompts.find(prompt => prompt.text.includes('本任务：Alpha'))
    expect(implementation?.text).toContain(instruction)
  })
  it('persists interrupted work without replay and attributes native approval to the workflow session', async () => {
    const f = fixture({ permission: true }); await f.prepare(); await f.action('run')
    await wait(() => f.asks.list(scope, { status: 'pending' }).length > 0)
    const ask = f.asks.list(scope, { status: 'pending' })[0]!
    expect(f.rooms.sessionOwner(ask.source.session_ref!, scope)?.id).toBe('room')
    const restored = new RoleRoomStore(f.file).get('room')!.workflows![0]!
    expect(restored.state).toBe('interrupted'); expect(restored.tasks.some(t => t.state === 'interrupted')).toBe(true)
    f.rooms.stop('room', scope); expect((await f.finish()).state).toBe('cancelled')
    expect(git(f.cwd, 'rev-parse', 'HEAD')).toBe(f.base)
  })
})

function pairedFixture() {
  const f = fixture()
  const primary = f.rooms.view('room', scope).cwd
  const api = join(primary, '..', 'api')
  mkdirSync(api)
  git(api, 'init', '-b', 'main')
  git(api, 'config', 'user.name', 'Workflow Test')
  git(api, 'config', 'user.email', 'workflow@example.invalid')
  writeFileSync(join(api, 'AGENTS.md'), 'API_RULE_2026')
  git(api, 'add', '.')
  git(api, 'commit', '-m', 'api')
  const base = git(api, 'rev-parse', 'HEAD')
  const spec = { ...scope, hostId: 'host-A', revision: 8, primary, peers: [{id: 'api', root: api}] }
  vi.stubEnv('LUMO_NODE_ID', spec.hostId)
  vi.stubEnv('LUMO_PROJECT_REPOSITORIES', JSON.stringify([spec]))
  cleanup.push(() => vi.unstubAllEnvs())
  f.input.repositories = {hostId: spec.hostId, revision: spec.revision, ids: ['api']}
  f.input.tasks![1]!.repositoryId = 'api'
  f.input.tasks![1]!.dependsOn = ['alpha']
  f.input.checks = [
    {id: 'api-unit', repositoryId: 'api', command: process.execPath, args: ['-e', "require('node:fs').accessSync('beta.txt')"]},
    {id: 'contract', command: process.execPath, args: ['-e', `
      const peers = JSON.parse(process.env.LUMO_PROJECT_CANDIDATES)
      if (process.env.LUMO_PROJECT_REPOSITORIES || !peers.api.commit || process.cwd() !== peers.main.path) process.exit(4)
      require('node:fs').accessSync(peers.api.path + '/beta.txt')
      require('node:fs').accessSync('alpha.txt')
    `]},
  ]
  const merge = (repositoryId: string, candidate: string) =>
    f.rooms.workflow('room', {action: 'merge', runId: f.input.id, repositoryId, candidate}, scope)
  return { ...f, spec, api, apiBase: base, merge }
}

describe('project repository sets', { timeout: 60_000 }, () => {
  it('verifies the combined snapshot and only fast-forwards an explicitly confirmed repository', async () => {
    const f = pairedFixture()
    expect(f.rooms.view('room',scope).repositoryOptions).toEqual(f.input.repositories)
    await f.prepare(); await f.action('run')
    const ready = await f.finish()
    expect(ready.state, ready.error).toBe('ready')
    const peer = ready.group!.peers[0]!
    expect(peer.repository.baseCommit).toBe(f.apiBase)
    expect(f.prompts[1]!.text).toContain('API_RULE_2026')
    expect(ready.results.map(r => r.commit)).toEqual([peer.commit, ready.commit])
    const candidate = ready.review!.candidate!
    expect(candidate).toContain(peer.commit)
    const previous = { savedAt: ready.updatedAt, results: ready.results, commit: ready.commit, peerCommits: [peer.commit], review: ready.review }
    expect(() => decodeProjectWorkflow({ ...ready, previousEvidence: [previous] })).not.toThrow()
    expect(() => decodeProjectWorkflow({ ...ready, previousEvidence: [{ ...previous, peerCommits: [peer.repository.baseCommit] }] })).toThrow('验收结果')
    expect(git(f.api, 'rev-parse', 'HEAD')).toBe(f.apiBase)
    await expect(f.action('merge')).rejects.toThrow('目标仓库')
    await expect(f.merge('api', 'stale')).rejects.toThrow('目标仓库')
    await f.merge('api', candidate)
    const partial = await f.finish()
    expect(partial.state, partial.error).toBe('ready')
    expect(partial.group!.merged).toEqual(['api'])
    expect(git(f.api, 'rev-parse', 'HEAD')).toEqual(peer.commit)
    expect(git(f.cwd, 'rev-parse', 'HEAD')).toEqual(f.base)
    writeFileSync(join(f.cwd, 'pending.txt'), 'keep')
    await f.merge('main', candidate)
    expect((await f.finish()).state).toBe('failed')
    expect(git(f.cwd, 'rev-parse', 'HEAD')).toEqual(f.base)
    expect(readFileSync(join(f.cwd, 'pending.txt'), 'utf8')).toBe('keep')
    rmSync(join(f.cwd, 'pending.txt'))
    await f.action('reconcile')
    expect((await f.finish()).group!.merged).toEqual(['api'])
    await f.merge('main', candidate)
    expect((await f.finish()).state).toBe('merged')
    expect(new RoleRoomStore(f.file).get('room')!.workflows![0]!.group!.merged).toEqual(['api', 'main'])
  }, 120_000)
  it('rejects unbound repositories and invalidates a changed host or revision', async () => {
    const f = pairedFixture()
    f.input.repositories!.ids = ['../hidden']
    await expect(f.prepare()).rejects.toThrow('未授权')
    f.input.repositories!.ids = ['api']
    await f.prepare()
    vi.stubEnv('LUMO_NODE_ID','other')
    expect(f.rooms.view('room',scope).workflows).toEqual([])
    await expect(f.action('run')).rejects.toThrow('宿主')
    vi.stubEnv('LUMO_NODE_ID', 'host-A')
    vi.stubEnv('LUMO_PROJECT_REPOSITORIES',JSON.stringify([{...f.spec,revision: 9}]))
    await expect(f.action('run')).rejects.toThrow('映射')
    expect(f.prompts).toHaveLength(0)
  })
  it('requires a check per repository before starting any task', async () => {
    const f = pairedFixture()
    f.input.checks!.shift()
    await f.prepare()
    await expect(f.action('run')).rejects.toThrow('缺少：api')
    expect(f.prompts).toHaveLength(0)
  })
})

function strictReview(failed?: string) {
  return JSON.stringify({
    verdict: failed ? 'changes_requested' : 'approved',
    summary: failed ? 'Missing edge case' : 'Checked both implementations',
    findings: failed ? ['Cover edge case in ' + failed] : [],
    criteria: tasks.map(({ id }) => ({
      taskId: id, criterion: 1, passed: id !== failed, checkIds: ['files'],
      evidence: id === failed ? 'Edge case missing in ' + id + '.txt' : id + '.txt verified by files',
    })),
  })
}

function singleTask(f: ReturnType<typeof fixture>) {
  f.input.tasks = [structuredClone(tasks[0]!)]
  f.input.checks = [{ id: 'files', command: process.execPath, args: ['-e', "require('node:fs').accessSync('alpha.txt')"] }]
}

describe('project workflow recovery and autonomous collaboration', { timeout: 120_000 }, () => {
  it('repairs the selected task and its dependent from fresh inputs, keeping independent work and rejecting stale requests', async () => {
    let revision = 0, reviews = 0
    const f = fixture({ expectParallel: true, respond: ({ engine, cwd, text }) => {
      if (engine === 'tool-c' && ++reviews === 1) return JSON.stringify({ verdict: 'changes_requested', summary: 'Update alpha', findings: ['Revise alpha'] })
      if (text.includes('本任务：Alpha')) writeFileSync(join(cwd, 'revision.txt'), String(++revision))
      if (text.includes('本任务：Gamma')) {
        writeFileSync(join(cwd, 'observed.txt'), readFileSync(join(cwd, 'revision.txt')))
        return 'Used upstream revision'
      }
    } })
    f.input.tasks!.push({ ...tasks[0]!, id: 'gamma', title: 'Gamma', instruction: 'Read revision.txt', acceptanceCriteria: ['observed.txt mirrors revision.txt'], dependsOn: ['alpha'] })
    f.input.checks!.push({ id: 'observed', command: process.execPath, args: ['-e', "const read=n=>require('node:fs').readFileSync(n+'.txt','utf8');if(read('observed')!==read('revision'))process.exit(3)"] })
    await f.prepare(); await f.action('run')
    const first = await f.finish()
    expect(first.state, first.error).toBe('failed')
    expect(first.review?.verdict).toBe('changes_requested')
    expect(f.peak()).toBe(2)
    const request = { action: 'repair', runId: first.id, expected: first.updatedAt, taskIds: ['alpha'], reason: 'Use the newest revision' }
    const dispatch = (input: unknown) => f.rooms.workflow('room', input, scope)
    await expect(dispatch({ ...request, expected: first.createdAt })).rejects.toThrow()
    await expect(dispatch({ ...request, taskIds: ['missing'] })).rejects.toThrow()
    await expect(dispatch({ ...request, reason: '  ' })).rejects.toThrow()
    await expect(dispatch({ action: 'resume', runId: first.id, expected: first.updatedAt })).rejects.toThrow()
    expect(f.current()).toEqual(first)
    await dispatch(request)
    const repaired = await f.finish()
    expect(repaired.state, repaired.error).toBe('ready')
    expect(repaired.reworks).toMatchObject([{ mode: 'repair', taskIds: ['alpha', 'gamma'], reason: request.reason }])
    expect(repaired.reworks![0]!.prior).toContainEqual(expect.objectContaining({ taskId: 'alpha', head: first.tasks[0]!.changes!.head }))
    expect(repaired.previousEvidence?.[0]).toMatchObject({ commit: first.commit, review: first.review, results: first.results })
    expect(repaired.tasks[1]).toEqual(first.tasks[1])
    expect(f.prompts.filter(p => p.engine === 'tool-b')).toHaveLength(1)
    expect(repaired.tasks[0]!.workspace!.path).not.toBe(first.tasks[0]!.workspace!.path)
    const spoofed = structuredClone(repaired)
    spoofed.tasks[0]!.workspace = first.tasks[0]!.workspace!
    expect(() => decodeProjectWorkflow(spoofed)).toThrow('任务工作区')
    expect(readFileSync(join(repaired.integration!.path, 'observed.txt'), 'utf8')).toBe('2')
    expect(readFileSync(join(first.integration!.path, 'observed.txt'), 'utf8')).toBe('1')
    expect(repaired.results.map(r => r.commit)).toEqual([repaired.commit, repaired.commit])
    expect(new RoleRoomStore(f.file).get('room')!.workflows![0]!.reworks).toEqual(repaired.reworks)
    await expect(dispatch(request)).rejects.toThrow()
    expect(git(f.cwd, 'rev-parse', 'HEAD')).toBe(f.base)
  })

  it('restores a mid-approval snapshot after restart and resumes only the interrupted dependency', async () => {
    const options = { permission: true, dependency: true }, f = fixture(options)
    await f.prepare(); await f.action('run')
    const pending = () => f.asks.list(scope, { status: 'pending' })
    await wait(() => pending().length === 1)
    f.asks.answer(pending()[0]!.id, 'yes', scope)
    await wait(() => f.current().tasks[0]!.state === 'completed' && pending().length === 1)
    const snapshot = join(f.root, 'restart.json')
    cpSync(f.file, snapshot)
    cpSync(f.file + '.rooms', snapshot + '.rooms', { recursive: true })
    f.rooms.stop('room', scope)
    expect((await f.finish()).state).toBe('cancelled')
    options.permission = false
    const restored = new RoleRooms(f.host, new RoleRoomStore(snapshot))
    cleanup.push(() => restored.dispose())
    const view = () => restored.view('room', scope)
    const interrupted = view().workflows![0]!
    expect(interrupted.state).toBe('interrupted')
    expect(interrupted.tasks.map(t => t.state)).toEqual(['completed', 'interrupted'])
    expect(f.prompts).toHaveLength(2)
    const request = { action: 'resume', runId: interrupted.id, expected: interrupted.updatedAt }
    await restored.workflow('room', request, scope)
    await wait(() => !view().busy)
    const resumed = view().workflows![0]!
    expect(resumed.state, resumed.error).toBe('ready')
    expect(resumed.reworks).toMatchObject([{ mode: 'resume', taskIds: ['beta'] }])
    expect(resumed.tasks[0]).toEqual(interrupted.tasks[0])
    expect(resumed.sessionHistory).toContain(interrupted.tasks[1]!.sessionId)
    expect(resumed.tasks[1]!.sessionId).not.toBe(interrupted.tasks[1]!.sessionId)
    expect(f.prompts.map(p => p.engine)).toEqual(['tool-a', 'tool-b', 'tool-b', 'tool-c'])
    await expect(restored.workflow('room', request, scope)).rejects.toThrow()
    expect(git(f.cwd, 'rev-parse', 'HEAD')).toBe(f.base)
  })

  it.each([true, false])('bounds automatic rework to failed criteria and repeats checks and independent review (fixed=%s)', async fixed => {
    let reviews = 0, attempts = 0
    const f = fixture({ respond: ({ engine, cwd }) => {
      if (engine === 'tool-c') return strictReview(++reviews > 1 && fixed ? undefined : 'beta')
      if (engine === 'tool-b') writeFileSync(join(cwd, 'iteration.txt'), String(++attempts))
    } })
    f.input.policy = { strictEvidence: true, autoRework: true, maxReworks: 1 }
    await f.prepare(); await f.action('run')
    const run = await f.finish()
    expect(run.state, run.error).toBe(fixed ? 'ready' : 'failed')
    expect(run.reworks).toMatchObject([{ mode: 'auto', taskIds: ['beta'] }])
    expect(f.prompts.filter(p => p.engine === 'tool-a')).toHaveLength(1)
    expect(reviews).toBe(2); expect(attempts).toBe(2)
    const prior = run.previousEvidence![0]!
    expect(prior.review?.criteria?.[1]).toMatchObject({ taskId: 'beta', passed: false, checkIds: ['files'] })
    expect(prior.commit).not.toBe(run.commit)
    expect(prior.results[0]!.commit).toBe(prior.commit)
    expect(run.results[0]!.commit).toBe(run.commit)
    expect(run.review?.criteria?.[1]?.passed).toBe(fixed)
    const tampered = structuredClone(run)
    tampered.previousEvidence![0]!.review!.criteria![0]!.checkIds = ['nonexistent']
    expect(() => decodeProjectWorkflow(tampered)).toThrow()
    expect(new RoleRoomStore(f.file).get('room')!.workflows![0]!.previousEvidence).toEqual(run.previousEvidence)
    expect(git(f.cwd, 'rev-parse', 'HEAD')).toBe(f.base)
    if (fixed) {
      await f.action('merge')
      expect((await f.finish()).state).toBe('merged')
      expect(readFileSync(join(f.cwd, 'iteration.txt'), 'utf8')).toBe('2')
    } else {
      await expect(f.action('merge')).rejects.toThrow()
      await expect(f.rooms.workflow('room', { action: 'repair', runId: run.id, expected: run.updatedAt, taskIds: ['beta'], reason: 'Over budget' }, scope)).rejects.toThrow()
      expect(f.prompts).toHaveLength(5)
    }
  })

  it('rejects approval without strict evidence and never guesses which task to retry', async () => {
    const f = fixture()
    f.input.policy = { strictEvidence: true, autoRework: true, maxReworks: 1 }
    await f.prepare(); await f.action('run')
    const run = await f.finish()
    expect(run.state).toBe('failed')
    expect(run.results).toMatchObject([{ state: 'passed' }])
    expect(run.reviewReply).toContain('approved')
    expect(run.review).toBeUndefined()
    expect(run.reworks ?? []).toHaveLength(0)
    expect(f.prompts).toHaveLength(3)
    await expect(f.action('merge')).rejects.toThrow()
  })

  it('retains the original cross-repository receipts and rebuilds only the explicitly selected peer task', async () => {
    const f = pairedFixture()
    const marker = join(f.root, 'allow-api')
    f.input.checks![0]!.args[1] += ";require('node:fs').accessSync(" + JSON.stringify(marker) + ")"
    await f.prepare(); await f.action('run')
    const first = await f.finish()
    expect(first.state).toBe('failed')
    expect(first.results[0]).toMatchObject({ id: 'api-unit', state: 'failed' })
    writeFileSync(marker, 'ready')
    await f.rooms.workflow('room', { action: 'repair', runId: first.id, expected: first.updatedAt, taskIds: ['beta'], reason: 'Rebuild API' }, scope)
    const repaired = await f.finish()
    expect(repaired.state, repaired.error).toBe('ready')
    expect(repaired.tasks[0]).toEqual(first.tasks[0])
    expect(repaired.tasks[1]!.workspace!.path).not.toBe(first.tasks[1]!.workspace!.path)
    expect(repaired.previousEvidence![0]).toMatchObject({ peerCommits: [first.group!.peers[0]!.commit], commit: first.commit, results: first.results })
    expect(repaired.results.map(r => r.commit)).toEqual([repaired.group!.peers[0]!.commit, repaired.commit])
    expect(repaired.results.every(r => r.candidate === repaired.review?.candidate)).toBe(true)
    expect(git(f.api, 'rev-parse', 'HEAD')).toBe(f.apiBase)
    expect(git(f.cwd, 'rev-parse', 'HEAD')).toBe(f.base)
  })

  it('routes one help request to an isolated peer and returns the answer to the original implementer', async () => {
    let requests = 0
    const question = 'Which file is required?', answer = 'Answer from peer: alpha.txt'
    const f = fixture({ respond: ({ engine, cwd }) => {
      if (engine === 'tool-a') {
        if (++requests === 1) return JSON.stringify({ help: { roleId: 'back', question } })
        writeFileSync(join(cwd, 'alpha.txt'), 'alpha\n')
        return 'Implemented after consulting backend'
      }
      if (engine === 'tool-b') return answer
    } })
    singleTask(f)
    await f.prepare(); await f.action('run')
    const run = await f.finish()
    expect(run.state, run.error).toBe('ready')
    expect(f.prompts.map(p => p.engine)).toEqual(['tool-a', 'tool-b', 'tool-a', 'tool-c'])
    expect(f.prompts[1]!.text).toContain(question)
    expect(f.prompts[1]!.cwd).not.toBe(f.prompts[0]!.cwd)
    expect(f.prompts[2]!.cwd).toBe(f.prompts[0]!.cwd)
    expect(f.prompts[2]!.text).toContain(answer)
    expect(run.assistance).toMatchObject([{ taskId: 'alpha', helperId: 'back', question, answer }])
    expect(run.sessionHistory).toContain(run.assistance![0]!.sessionId)
    expect(run.usage?.turns).toBe(4)
    expect(new RoleRoomStore(f.file).get('room')!.workflows![0]!.assistance).toEqual(run.assistance)
    expect(() => decodeProjectWorkflow({ ...run, assistance: [{ ...run.assistance![0], helperId: run.reviewerId }] })).toThrow()
    expect(git(f.cwd, 'rev-parse', 'HEAD')).toBe(f.base)
  })

  it('fails a request to the independent reviewer before dispatch, then resumes the failed task in a fresh workspace', async () => {
    let first = true
    const f = fixture({ respond: ({ engine }) => {
      if (engine === 'tool-a' && first) {
        first = false
        return JSON.stringify({ help: { roleId: 'reviewer', question: 'Do the implementation for me?' } })
      }
    } })
    singleTask(f)
    await f.prepare(); await f.action('run')
    const failed = await f.finish()
    expect(failed.state).toBe('failed')
    expect(failed.tasks[0]!.state).toBe('failed')
    expect(f.prompts).toHaveLength(1)
    await f.rooms.workflow('room', { action: 'resume', runId: failed.id, expected: failed.updatedAt }, scope)
    const resumed = await f.finish()
    expect(resumed.state, resumed.error).toBe('ready')
    expect(resumed.tasks[0]!.workspace!.path).not.toBe(failed.tasks[0]!.workspace!.path)
    expect(f.prompts.map(p => p.engine)).toEqual(['tool-a', 'tool-a', 'tool-c'])
    expect(git(f.cwd, 'rev-parse', 'HEAD')).toBe(f.base)
  })
})

describe('workflow checkpoints and evidence boundaries', { timeout: 60_000 }, () => {
  it('keeps all configured check receipts and blocks a repair if a retained checkout became dirty', async () => {
    const f = fixture({ failCheck: true })
    f.input.checks!.push({ id: 'other', command: process.execPath, args: ['-e', 'process.exit(0)'] })
    await f.prepare(); await f.action('run')
    const first = await f.finish()
    expect(first.results.map(r => [r.id, r.state])).toEqual([['files', 'failed'], ['other', 'passed']])
    expect(first.review).toBeUndefined()
    const path = join(first.tasks[0]!.workspace!.path, 'pending.txt')
    writeFileSync(path, 'leave me')
    const request = { action: 'repair', runId: first.id, expected: first.updatedAt, taskIds: ['beta'], reason: 'fix beta' }
    await f.rooms.workflow('room', request, scope)
    const stored = new RoleRoomStore(f.file).get('room')!.workflows![0]!
    expect(stored.updatedAt).not.toBe(request.expected)
    const second = await f.finish()
    expect(second.error).toMatch(/未提交/)
    expect(second.results).toEqual(first.results)
    expect(second.reworks).toBeUndefined()
    expect(readFileSync(path, 'utf8')).toBe('leave me')
    await expect(f.rooms.workflow('room', request, scope)).rejects.toThrow(/变化/)
    expect(f.prompts).toHaveLength(2)
  })

  it('restores interrupted planning as an editable draft and clears the policy without resending a prompt', async () => {
    const f = fixture()
    f.input.policy = { maxTokens: 120, strictEvidence: true }
    await f.prepare()
    const saved = f.store.get('room')!
    saved.workflows![0]!.state = 'planning'
    f.store.put(saved)
    const restored = new RoleRooms(f.host, new RoleRoomStore(f.file))
    cleanup.push(() => restored.dispose())
    const run = restored.view('room', scope).workflows![0]!
    expect(run.state).toBe('draft')
    expect(run.tasks.every(t => t.state === 'pending')).toBe(true)
    const updated = await restored.workflow('room', { action: 'update', runId: run.id, policy: {} }, scope)
    expect(updated.workflows![0]!.policy).toBeUndefined()
    expect(f.prompts).toHaveLength(0)
  })

  it('parses a complete structured review beyond the compatible record preview', async () => {
    const criteria = [{ taskId: 'alpha', criterion: 1, passed: true, evidence: 'alpha.txt verified', checkIds: ['files'] }]
    const review = '{' + ' '.repeat(8300) + JSON.stringify({ verdict: 'approved', summary: 'Verified', findings: [], criteria }).slice(1)
    const f = fixture({ review })
    singleTask(f)
    await f.prepare(); await f.action('run')
    const run = await f.finish()
    expect(run.state, run.error).toBe('ready')
    expect(run.reviewReply!.length).toBeLessThanOrEqual(8192)
    expect(run.reviewReply).toContain('截断')
    expect(run.review!.criteria).toEqual(criteria)
    expect(new RoleRoomStore(f.file).get('room')!.workflows![0]!.review).toEqual(run.review)
  })

  it('retains an ambiguous reviewer response without certifying a contradictory approval', async () => {
    const f = fixture({ review: JSON.stringify({ verdict: 'approved', summary: 'Approved', findings: ['fix blocking issue'] }) })
    singleTask(f)
    await f.prepare(); await f.action('run')
    const failed = await f.finish()
    expect(failed.state).toBe('failed')
    expect(failed.reviewReply).toContain('fix blocking issue')
    expect(failed.review).toBeUndefined()
    expect(failed.error).toMatch(/不一致/)
    await expect(f.action('merge')).rejects.toThrow()
  })
})
