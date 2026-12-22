import { expect, it, vi } from 'vitest'
import { createThreadDispatch, type ThreadCommand } from '../src/thread-dispatch.ts'
import { threadRoundRunId } from '../src/thread-runner.ts'
import { commandNotice } from '../src/thread-command-management.ts'
import type { ThreadRegistryLike } from '../src/thread-registry.ts'
import type { ThreadRow } from '../src/thread.ts'

const thread: ThreadRow = {
  id: 't', realm: 'realm', project_id: 'project', node_id: 'node', task_id: 'task',
  coordinator_session_ref: 'parent', session_ref: 'session', workspace: 'thread/t/',
  state: 'idle', created_at: 'now', updated_at: 'now',
}
const round = {task_id: thread.task_id, attempt: 1}
const id = threadRoundRunId(thread.id, round, thread.realm)
const initial = '2026-12-22T08:10:00.000Z', renewed = '2026-12-22T08:21:00.000Z'
const command: ThreadCommand = {
  id, thread_id: thread.id, node_id: thread.node_id, realm: thread.realm, ...round,
  owner_user_id: 'u', coordinator_session_ref: 'parent', prompt: 'frozen request',
  state: 'waiting', wake_key: 'key', event_id: '', run_id: '', summary: '',
  metering_delegation: 'old-grant', meter_session_ref: `thread-authority-${id}`,
  authorization_expires_at: initial, wake_deadline: '2026-12-22T09:00:00Z',
}
const scope = {realm: 'realm', userId: 'u', projectId: 'project'}
const identity = {...scope, id, taskId: 'task'}
const renewal = {...identity, expectedExpiry: initial, signal: new AbortController().signal}
const waiting: ThreadCommand = {...command, state: 'pending', event_id: 'e', waiting_reason: 'waiting_authorization'}

function fixture(active = true, current = waiting, refusal?: number) {
  const calls: Array<{path: string; body?: Record<string, unknown>}> = []
  const start = vi.fn()
  const authorize = vi.fn(async () => ({}))
  const delegatePending = vi.fn(async (_realm: string, _parent: string, childSession: string, previous?: unknown) =>
    previous ? {id: 'new-grant', childSession, expiresAt: renewed} : {id: 'old-grant', childSession, expiresAt: initial})
  const adopt = vi.fn(async () => { throw Error('expired') })
  const dispatch = createThreadDispatch({
    ...scope, nodeId: thread.node_id, baseUrl: 'https://unit.invalid', token: 'test', pollMs: 10,
    registry: {get: async () => thread} as ThreadRegistryLike, authorize, local: {start},
    liveParent: session => active && session === 'parent' ? {id: session} : undefined,
    meterScope: {bind: vi.fn(), resolve: vi.fn(), adopt, delegatePending},
    fetch: async (url, init) => {
      const path = String(url).slice('https://unit.invalid'.length)
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({path, body})
      if (refusal) return new Response('', {status: refusal})
      if (path === '/thread-commands/claim') return Response.json({command: {...current, state: 'claimed', claim_token: 'a'.repeat(64)}})
      if (path.endsWith('/hold')) return Response.json(waiting)
      if (path.endsWith('/reconcile')) return Response.json({id, state: 'completed'})
      if (path.endsWith('/reauthorize')) return Response.json({...current, ...body, waiting_reason: undefined})
      if (path.startsWith('/thread-command-attention?')) return Response.json({items: []})
      if (path.startsWith('/thread-command-attention/')) return Response.json(current)
      if (path === '/threads/t/commands') return Response.json(command)
      if (path === '/thread-commands/' + id) return Response.json(current)
      throw Error('unexpected endpoint')
    },
  })
  return {dispatch, calls, authorize, delegatePending, start, adopt}
}

it('shows both deadlines and only public metadata to agent tools', () => {
  const summary = commandNotice({...command, claim_token: 'private'})
  expect(summary.authorization_expires_at).toBe(initial)
  expect(summary.notice).toContain('超过')
  expect(commandNotice(waiting).notice).toContain('重新授权')
  for (const prop of ['prompt','metering_delegation','claim_token','meter_session_ref','coordinator_session_ref']) {
    expect(summary).not.toHaveProperty(prop)
  }
})

it('passes the issued deadline rather than a local estimate at enqueue', async () => {
  const {dispatch, calls, delegatePending} = fixture()
  const request = {...command, thread, parent: {id:'parent'}, round, signal: new AbortController().signal}
  const raw = { ...request, authorization_expires_at: '2099-01-01T00:00:00Z' }
  // Simulate a previously absent command without weakening the production service.
  const fresh = createThreadDispatch({
    ...scope, baseUrl:'https://unit.invalid', token:'test', nodeId:'source', registry:{} as ThreadRegistryLike,
    authorize:vi.fn(), local:{start:vi.fn()}, meterScope:{bind:vi.fn(),resolve:vi.fn(),delegatePending},
    fetch:async(url, init) => {
      if (init?.method === 'GET') return new Response('', {status:404})
      calls.push({path:String(url), body:JSON.parse(String(init?.body))})
      return Response.json(command)
    },
  })
  await fresh.schedule(raw, {key:'key',deadline:command.wake_deadline!})
  expect(calls[0]?.body?.authorization_expires_at).toBe(initial)
  await fresh.close()
  await dispatch.close()
})

it('rejects the wrong actor or stale command before replacing its grant', async () => {
  const {dispatch, calls, delegatePending} = fixture()
  await expect(dispatch.threadCommandAttention({...scope,userId:'other'})).rejects.toThrow('access denied')
  await expect(dispatch.reconcileThreadCommand({...identity,projectId:'other'})).rejects.toThrow('access denied')
  await expect(dispatch.reauthorizeScheduled({...renewal,realm:'other'})).rejects.toThrow('access denied')
  expect(calls).toEqual([])
  await expect(dispatch.reauthorizeScheduled({...renewal,expectedExpiry:renewed})).rejects.toThrow('authorization changed')
  await expect(dispatch.reauthorizeScheduled({...renewal,taskId:'other'})).rejects.toThrow('authorization changed')
  expect(delegatePending).not.toHaveBeenCalled()
  await dispatch.close()
})

it.each([403, 404, 409])('maps a service-side refusal (%d) to the management contract', async status => {
  const {dispatch, delegatePending} = fixture(true, waiting, status)
  await expect(dispatch.reauthorizeScheduled(renewal)).rejects.toThrow(status === 403 ? 'access denied' : 'authorization changed')
  expect(delegatePending).not.toHaveBeenCalled()
  await dispatch.close()
})

it('does not trust an inactive parent, revoked authorizer, or a command already claimed', async () => {
  const inactive = fixture(false)
  await expect(inactive.dispatch.reauthorizeScheduled(renewal)).rejects.toThrow('access denied')
  expect(inactive.delegatePending).not.toHaveBeenCalled()
  const revoked = fixture()
  revoked.authorize.mockRejectedValueOnce(Error('revoked'))
  await expect(revoked.dispatch.reauthorizeScheduled(renewal)).rejects.toThrow('revoked')
  expect(revoked.delegatePending).not.toHaveBeenCalled()
  const claimed = fixture(true, {...waiting, state:'claimed'})
  await expect(claimed.dispatch.reauthorizeScheduled(renewal)).rejects.toThrow('authorization changed')
  expect(claimed.delegatePending).not.toHaveBeenCalled()
})

it('rechecks parent authority before posting the new grant and never starts a turn directly', async () => {
  const {dispatch, calls, authorize, start} = fixture()
  await dispatch.threadCommandAttention({...scope,after:'a/b'})
  await dispatch.reconcileThreadCommand(identity)
  await dispatch.reauthorizeScheduled(renewal)
  expect(calls).toMatchObject([
    {path:'/thread-command-attention?project_id=project&after=a%2Fb'},
    {path:`/thread-command-attention/${id}/reconcile`,body:{project_id:'project',task_id:'task'}},
    {path:`/thread-command-attention/${id}?project_id=project&task_id=task`},
    {path:`/thread-commands/${id}/reauthorize`,body:{previous_delegation:'old-grant',metering_delegation:'new-grant',
      authorization_expires_at:renewed, meter_session_ref:expect.stringMatching(new RegExp('^thread-authority-'+id+'-.+'))}},
  ])
  expect(authorize).toHaveBeenCalledTimes(2)
  expect(start).not.toHaveBeenCalled()
  await dispatch.close()
})

it('stops on authorization changes while replacement is in flight', async () => {
  const {dispatch, calls, authorize} = fixture()
  authorize.mockResolvedValueOnce({}).mockRejectedValueOnce(Error('revoked'))
  await expect(dispatch.reauthorizeScheduled(renewal)).rejects.toThrow('revoked')
  expect(calls).toHaveLength(1)
  await dispatch.close()
})

it('puts adoption failures on hold without running or sending a terminal receipt', async () => {
  const {dispatch,calls,start} = fixture()
  await dispatch.tick()
  expect(start).not.toHaveBeenCalled()
  expect(calls).toMatchObject([
    {path:'/thread-commands/claim'},
    {path:`/thread-commands/${id}/hold`,body:{node_id:'node',claim_token:'a'.repeat(64)}},
  ])
  await dispatch.close()
})

it('does not poll a pending command indefinitely when authority must be renewed', async () => {
  const {dispatch, calls} = fixture(true,{...waiting,wake_key:''})
  await expect(dispatch.runner.start({thread,round,parent:{id:'parent'},prompt:command.prompt,signal:AbortSignal.timeout(1000)}))
    .rejects.toThrow('重新授权')
  expect(calls).toHaveLength(1)
  await dispatch.close()
})
