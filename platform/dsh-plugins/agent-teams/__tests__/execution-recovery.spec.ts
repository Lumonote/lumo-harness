import { describe, expect, it, vi } from 'vitest'
import { AgentTeamsService } from '../src/service.ts'
import { MemoryTeamStore, parseTeamState, TeamRecordError } from '../src/store.ts'
import { MemoryCourier, channelId } from '../src/courier.ts'
import { isAcceptedDelivery, requeueTask, taskOutputDigest, type TeamState } from '../src/model.ts'
import type { MemberResult, MemberStartRequest } from '../src/roster.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const outcome = (stopReason = 'completed'): MemberResult => ({ output: [{ type: 'text', text: 'verified result' }], stopReason })

async function fixture() {
  const store = new MemoryTeamStore()
  const courier = new MemoryCourier()
  const result = deferred<MemberResult>()
  const started = deferred<MemberStartRequest>()
  const dispose = vi.fn(async () => {})
  const start = vi.fn(async (_provider: string, request: MemberStartRequest) => {
    started.resolve(request)
    return { id: 'run-1', result: result.promise, dispose }
  })
  const options = { resolveStore: () => ({ store, durable: true }), resolveCourier: () => courier,
    resolveSeam: () => ({ seam: { list: () => ['spawn'], start }, provider: { provider: 'spawn', kind: 'in-process' as const, reason: 'test' } }),
    stopTimeoutMs: 10, controlPollMs: 5 }
  const service = new AgentTeamsService(options)
  const other = new AgentTeamsService(options)
  await service.create({ id: 'team', name: 'team', topology: 'pipeline', subjects: ['produce', 'consume'], captainSessionId: 'captain' })
  await service.addMember('team', { name: 'alice' })
  await service.addMember('team', { name: 'bob' })
  await service.claim('team', 't1', 'alice')
  const dispatch = () => service.dispatchClaimed({ teamId: 'team', taskId: 't1', member: 'alice', attempt: 1, parent: {}, signal: new AbortController().signal })
  const task = async () => (await service.get('team')).tasks[0]!
  return { store, courier, result, started, dispose, start, service, other, dispatch, task }
}

async function completeFixture() {
  const f = await fixture()
  f.result.resolve(outcome())
  await f.dispatch()
  return f
}

function expected(task: TeamState['tasks'][number]) { return { attempt: task.attempt, outputDigest: taskOutputDigest(task) } }

describe('review is bound to an independently accepted delivery', () => {
  it('blocks dependents until review and rejects stale approvals after rework', async () => {
    const f = await completeFixture()
    const old = expected(await f.task())
    await expect(f.service.claim('team', 't2', 'bob')).rejects.toThrow(/依赖/)
    await expect(f.service.review('team', 't1', 'accepted', old)).rejects.toThrow(/可信船长/)
    await f.service.asCaptain('captain', () => f.service.review('team', 't1', 'changes_requested', old, 'add detail'))
    await f.service.claim('team', 't1', 'alice')
    expect((await f.task()).evidence).toBeUndefined()
    const attempt = (await f.task()).attempt
    await f.service.dispatchClaimed({ teamId: 'team', taskId: 't1', member: 'alice', attempt, parent: {}, signal: new AbortController().signal })
    await expect(f.service.asCaptain('captain', () => f.service.review('team', 't1', 'accepted', old))).rejects.toMatchObject({ code: 'CONFLICT' })
    await f.service.asCaptain('captain', async () => f.service.review('team', 't1', 'accepted', expected(await f.task())))
    await expect(f.service.claim('team', 't2', 'bob')).resolves.toBeDefined()
    const saved = parseTeamState(JSON.parse(JSON.stringify(await f.service.get('team'))), 'team')
    expect(isAcceptedDelivery(saved.tasks[0]!)).toBe(true)
    saved.tasks[0]!.evidence = ['run:other']
    expect(isAcceptedDelivery(saved.tasks[0]!)).toBe(false)
  })
  it.each(['acceptance', 'evidence'] as const)('cannot approve missing %s or a mutated version', async field => {
    const f = await completeFixture()
    const before = expected(await f.task())
    const team = await f.service.get('team')
    delete team.tasks[0]![field]
    await f.store.save(team)
    await expect(f.service.asCaptain('captain', () => f.service.review('team', 't1', 'accepted', before))).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(f.service.asCaptain('captain', async () => f.service.review('team', 't1', 'accepted', expected(await f.task())))).rejects.toMatchObject({ code: 'BAD_STATE' })
  })
})

describe('execution termination and replay safety', () => {
  it('aborts and disposes immediately, but waits for a real result to confirm stop', async () => {
    const f = await fixture()
    const running = f.dispatch()
    const request = await f.started.promise
    await f.service.cancel('team', 't1')
    expect(request.signal.aborted).toBe(true)
    expect(f.dispose).toHaveBeenCalledOnce()
    expect((await f.task()).execution?.stop?.state).toBe('unknown')
    expect((await f.service.status('team')).settled).toBe(false)
    await expect(f.service.remove('team')).rejects.toMatchObject({ code: 'CONFLICT' })
    f.result.resolve(outcome('aborted'))
    await running
    expect(await f.task()).toMatchObject({ status: 'cancelled', execution: { state: 'finished', stop: { state: 'confirmed' } } })
    expect(f.dispose).toHaveBeenCalledOnce()
  })
  it('requires the old execution to end before reassignment and clears its identity', async () => {
    const f = await fixture()
    const running = f.dispatch()
    await f.started.promise
    await expect(f.service.reassign('team', 't1', 'bob')).rejects.toMatchObject({ code: 'CONFLICT' })
    const snapshot = await f.service.get('team')
    expect(() => requeueTask(snapshot, 't1', Date.now())).toThrow(/确认停止/)
    f.result.resolve(outcome('aborted'))
    await running
    await f.service.reassign('team', 't1', 'bob')
    expect(await f.task()).toMatchObject({ status: 'pending', assignee: 'bob', attempt: 2 })
    expect((await f.task()).execution).toBeUndefined()
    expect(f.start).toHaveBeenCalledOnce()
  })
  it('observes cancellation requested by a different service instance', async () => {
    const f = await fixture()
    const running = f.dispatch()
    const request = await f.started.promise
    await f.other.cancel('team', 't1')
    await vi.waitFor(() => expect(request.signal.aborted).toBe(true))
    expect(f.dispose).toHaveBeenCalledOnce()
    f.result.resolve(outcome('aborted'))
    await running
    expect((await f.task()).execution?.stop?.state).toBe('confirmed')
  })
  it('removes a member only after its execution stops and drops the old execution identity', async () => {
    const f = await fixture()
    const running = f.dispatch()
    await f.started.promise
    await expect(f.service.removeMember('team', 'alice')).rejects.toMatchObject({ code: 'CONFLICT' })
    f.result.resolve(outcome('aborted'))
    await running
    const updated = await f.service.removeMember('team', 'alice')
    expect(updated.members.map(member => member.name)).toEqual(['bob'])
    expect(updated.tasks[0]).toMatchObject({ status: 'pending', attempt: 2 })
    expect(updated.tasks[0]?.execution).toBeUndefined()
    expect(updated.tasks[0]?.assignee).toBeUndefined()
    expect(() => parseTeamState(JSON.parse(JSON.stringify(updated)), 'team')).not.toThrow()
  })
  it('cancels before provider invocation while channel creation is pending', async () => {
    const f = await fixture()
    const opened = deferred<void>(); const release = deferred<void>()
    vi.spyOn(f.courier, 'open').mockImplementation(async () => { opened.resolve(); await release.promise })
    const running = f.dispatch().catch(error => error)
    await opened.promise
    await f.other.cancel('team', 't1')
    release.resolve()
    await running
    expect(f.start).not.toHaveBeenCalled()
    expect((await f.task()).execution?.stop?.state).toBe('confirmed')
  })
  it('reserves each attempt once even across service instances', async () => {
    const f = await fixture()
    const running = f.dispatch()
    await f.started.promise
    await expect(f.other.dispatchClaimed({ teamId: 'team', taskId: 't1', member: 'alice', attempt: 1, parent: {}, signal: new AbortController().signal })).rejects.toMatchObject({ code: 'CONFLICT' })
    f.result.resolve(outcome())
    await running
    expect(f.start).toHaveBeenCalledOnce()
  })
  it('continues result collection if persisting the run identity fails', async () => {
    const f = await fixture()
    const cas = f.store.compareAndSet.bind(f.store)
    vi.spyOn(f.store, 'compareAndSet').mockImplementation(async (id, before, next) => {
      if (next?.tasks[0]?.execution?.state === 'running') throw new Error('database unavailable')
      return cas(id, before, next)
    })
    f.result.resolve(outcome())
    await f.dispatch()
    expect(await f.task()).toMatchObject({ status: 'completed', execution: { runId: 'run-1', state: 'finished' } })
    expect(f.dispose).toHaveBeenCalledOnce()
  })
  it('a rejected provider result leaves execution unknown and never replays it', async () => {
    const f = await fixture()
    f.start.mockImplementationOnce(async (_provider, request) => { f.started.resolve(request); return { id: 'run-1', result: Promise.reject(new Error('connection lost')), dispose: f.dispose } })
    await expect(f.dispatch()).rejects.toThrow('connection lost')
    expect((await f.task()).execution?.state).toBe('unknown')
    expect((await f.other.reconcile('team')).unknown).toEqual(['t1'])
    expect(f.start).toHaveBeenCalledOnce()
  })
})

describe('recover only a matching durable result without invoking the member again', () => {
  it.each(['journal', 'mailbox', 'failure'] as const)('restores from %s across service instances', async source => {
    const f = await fixture()
    const cas = f.store.compareAndSet.bind(f.store)
    let crash = true
    vi.spyOn(f.store, 'compareAndSet').mockImplementation(async (id, before, next) => {
      const task = next?.tasks[0]
      if (crash && (task?.status === 'completed' || task?.status === 'failed'
        || (source !== 'journal' && task?.execution?.result))) throw new Error('crash before board update')
      return cas(id, before, next)
    })
    if (source === 'journal') vi.spyOn(f.courier, 'settle').mockRejectedValue(new Error('mailbox unavailable'))
    f.result.resolve(outcome(source === 'failure' ? 'error' : 'completed'))
    await f.dispatch()
    expect((await f.task()).status).toBe('claimed')
    crash = false
    expect((await f.other.reconcile('team')).finalized).toEqual(['t1'])
    expect(await f.task()).toMatchObject({ status: source === 'failure' ? 'failed' : 'completed', output: 'verified result', execution: { state: 'finished', result: { runId: 'run-1' } } })
    expect((await f.other.reconcile('team')).finalized).toEqual([])
    expect(f.start).toHaveBeenCalledOnce()
    const persisted = parseTeamState(JSON.parse(JSON.stringify(await f.service.get('team'))), 'team')
    expect(persisted.tasks[0]?.execution?.result?.runId).toBe('run-1')
  })
  it.each(['attempt', 'teamId', 'member', 'runId'] as const)('rejects a mismatched %s in a result envelope', async field => {
    const f = await completeFixture()
    const team = await f.service.get('team')
    const task = team.tasks[0]!
    task.status = 'claimed'
    const envelope = { ...task.execution!.result!, [field]: field === 'attempt' ? 55 : 'other' }
    if (field === 'runId') envelope.evidence = ['run:other']
    task.execution!.result = undefined
    await f.store.save(team)
    vi.spyOn(f.courier, 'state').mockResolvedValue('resolved')
    vi.spyOn(f.courier, 'await').mockResolvedValue({ state: 'resolved', value: envelope })
    expect((await f.other.reconcile('team')).unknown).toEqual(['t1'])
    expect((await f.task()).status).toBe('claimed')
    task.execution!.result = envelope
    expect(() => parseTeamState(JSON.parse(JSON.stringify(team)), 'team')).toThrow(TeamRecordError)
    expect(f.start).toHaveBeenCalledOnce()
  })
  it('does not requeue an expired mailbox when the original outcome is unknown', async () => {
    const f = await fixture()
    await f.courier.open(channelId('team', 't1', 1), 1)
    vi.spyOn(f.courier, 'state').mockResolvedValue('expired')
    expect((await f.other.reconcile('team')).unknown).toEqual(['t1'])
    expect(await f.task()).toMatchObject({ status: 'claimed', attempt: 1 })
    expect(f.start).not.toHaveBeenCalled()
  })
})
