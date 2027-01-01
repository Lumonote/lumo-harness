import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { DualPluginGateway, handleMcpMessage, LocalDecider, toDshTool } from '../../dual-plugins/src/index.ts'
import { SessionOwnerClient } from '../../../shared/session-owners.ts'
import type { ApiRequest } from '../src/http-runtime.ts'
import { SandboxChat } from '../src/sandbox-chat.ts'
import { dispatchSandbox, sandboxPoolRevision } from '../src/sandbox-routes.ts'
import { registerSandboxTools, sandboxManifest } from '../src/sandbox-tools.ts'

vi.mock('../src/sandbox-routes.ts', async original => ({
  ...await original<typeof import('../src/sandbox-routes.ts')>(),
  dispatchSandbox: vi.fn(), sandboxPoolRevision: vi.fn(),
}))
const dispatch = vi.mocked(dispatchSandbox)
const revision = vi.mocked(sandboxPoolRevision)
const identity = { realm: 'demo', userId: 'alice', roles: ['operator'], projectId: 'project' }
const caller = { ...identity, sessionRef: 'session-1', channel: 'platform' as const }
const resident = 'lumo-sb-' + 'a'.repeat(32)
const command = { action: 'run', pool: 'lab', id: resident, code: 'print("private-data")' }
const disposers: Array<() => void> = []
afterEach(() => {
  disposers.splice(0).forEach(fn => fn())
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

function fixture(deploymentMode: 'local' | 'cluster' = 'local') {
  const config = { ...identity, deploymentMode, sessionControlUrl: 'https://control.test', controlPlaneToken: 'secret' }
  const logs = vi.spyOn(console, 'info').mockImplementation(() => {})
  const gateway = new DualPluginGateway({ decider: new LocalDecider({ askHigh: false }), defaults: identity })
  const chat = new SandboxChat(config, c => c.sessionRef === caller.sessionRef)
  disposers.push(registerSandboxTools(gateway, chat))
  revision.mockReturnValue('original')
  dispatch.mockResolvedValue({ status: 200, body: { stdout: 'ok' } })
  async function request(path: string, data: object, who = identity) {
    const host = '127.0.0.1:3080'
    const req = Object.assign(Readable.from([JSON.stringify(data)]), {
      method: 'POST', url: path, socket: { remoteAddress: '127.0.0.1' },
      headers: { host, origin: 'http://' + host, 'content-type': 'application/json' },
    })
    let status = 0, json = '{}'
    const res = { writeHead(s: number) { status = s }, end(text: string) { json = text } }
    await chat.handle({ config, req, res, pathname: path, identity: who } as unknown as ApiRequest)
    return { status, body: JSON.parse(json) }
  }
  async function poll(channel = 'platform', sessionId = caller.sessionRef, who = identity) {
    return (await request('/lumo/api/task-sources/chat/pending', { channel, sessionIds: [sessionId] }, who)).body.previews ?? []
  }
  async function review(channel = 'platform') {
    let ticket
    await vi.waitFor(async () => { [ticket] = await poll(channel); expect(ticket).toBeDefined() }, { interval: 5 })
    const { sessionId, confirmationId, phrase } = ticket!
    return { preview: ticket!, approval: { sessionId, confirmationId, phrase, channel, decision: 'approve' } }
  }
  const answer = (data: object, who = identity) => request('/lumo/api/sandboxes/chat/answer', data, who)
  return { gateway, chat, poll, review, answer, logs }
}

it('resolves a native temporary run on the authenticated poll and executes exactly the approved template once', async () => {
  const { gateway, chat, poll, review, answer, logs } = fixture()
  const tool = toDshTool(gateway, sandboxManifest.tools.find(t => t.name === 'sandbox_request')!,
    async () => chat.nativeCaller(caller))
  const input = { action: 'run', task: 'GPU python', code: command.code }
  dispatch.mockResolvedValueOnce({ status: 200, body: { recommendation: { pool: 'gpu', profile: 'python-cuda' } } })
  const result = tool.execute!(input, {} as never)
  const { preview, approval } = await review()
  expect(preview).toMatchObject({ sandbox: true, action: 'run', input: {
    pool: '"gpu"', profile: '"python-cuda"', code: JSON.stringify(input.code),
  } })
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ identity }), {
    action: 'recommend', task: input.task, intent: 'temporary',
  })
  input.code = 'other-code'
  expect(await poll('acp')).toEqual([])
  expect(await poll('platform', 'wrong')).toEqual([])
  expect(await poll('platform', caller.sessionRef, { ...identity, userId: 'bob' })).toEqual([])
  expect((await answer({ ...approval, phrase: 'wrong' })).status).toBe(409)
  expect((await answer({ ...approval, sessionId: 'other' })).status).toBe(409)
  expect((await answer({ ...approval, code: 'replacement' })).status).toBe(400)
  expect((await answer(approval, { ...identity, projectId: 'different' })).status).toBe(409)
  const answers = await Promise.all([answer(approval), answer(approval)])
  expect(answers.map(a => a.status).sort()).toEqual([200, 409])
  expect(dispatch).toHaveBeenCalledTimes(2)
  expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ identity }), {
    action: 'run', pool: 'gpu', profile: 'python-cuda', code: command.code, confirmed: true,
  })
  expect(await result).toEqual({ stdout: 'ok' })
  expect(JSON.stringify(logs.mock.calls)).not.toMatch(/private-data|other-code|确认|secret|operator/u)
})

it('routes an ACP browser operation only to the running member and returns the approved screenshot as native MCP content', async () => {
  const { gateway, review, answer } = fixture()
  const args = { action: 'browser', event: 'screenshot', pool: 'lab', id: resident }
  const result = handleMcpMessage(gateway, { ...caller, channel: 'acp' }, {
    method: 'tools/call', id: 1, params: { name: 'sandbox_request', arguments: args },
  })
  const { approval } = await review('acp')
  expect(dispatch).not.toHaveBeenCalled()
  dispatch.mockResolvedValueOnce({ status: 200, body: { image: 'abc=', title: 'title' } })
  expect((await answer(approval)).status).toBe(200)
  expect(JSON.stringify(await result)).toContain('image/jpeg')
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.anything(), { ...args, confirmed: true })
})

it('lists scoped snapshot metadata but requires a fresh approval for idle save or deletion', async () => {
  const { gateway, poll, review, answer } = fixture()
  const scope = { pool: 'lab', profile: 'project' }
  const valid = { ...scope, action: 'delete_snapshot', snapshot: 'snap-' + 'a'.repeat(32) }
  expect((await gateway.invoke('sandbox_list', { profile: 'project' }, caller)).ok).toBe(false)
  expect((await gateway.invoke('sandbox_list', valid, caller)).ok).toBe(false)
  const listing = gateway.invoke('sandbox_list', scope, caller)
  await vi.waitFor(async () => {
    expect(await poll()).toEqual([])
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.anything(), { ...scope, action: 'list_snapshots' })
  }, { interval: 5 })
  expect((await listing).ok).toBe(true)
  for (const request of [valid, { ...scope, action: 'create', auto_snapshot: true }]) {
    dispatch.mockClear()
    const result = gateway.invoke('sandbox_request', request, caller)
    const { preview, approval } = await review()
    expect(preview.action).toBe(request.action)
    expect(dispatch).not.toHaveBeenCalled()
    expect((await answer(approval)).status).toBe(200)
    expect((await result).ok).toBe(true)
    expect((await answer(approval)).status).toBe(409)
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.anything(), { ...request, confirmed: true })
  }
})

it('sends ZIP data only to the approving browser and keeps binary data out of native model text', async () => {
  const { gateway, review, answer } = fixture()
  for (const action of ['export_zip', 'browser']) {
    const result = gateway.invoke('sandbox_request', { pool: 'lab', id: resident, action,
      ...(action === 'browser' && { event: 'screenshot' }) }, caller)
    const { approval } = await review()
    const data = 'YWN0dWFsLWJpbmFyeQ=='
    dispatch.mockResolvedValueOnce({ status: 200, body: action === 'browser' ? { image: data, title: '页面标题', controls: '30 22 button 打开' } : { archive: data } })
    const receipt = await answer(approval)
    expect(receipt.body.archive).toBe(action === 'export_zip' ? data : undefined)
    const response = await result
    expect(response.ok).toBe(true)
    expect(JSON.stringify(response)).not.toContain(data)
    if (action === 'browser') {
      expect(JSON.stringify(response)).toContain('页面标题')
      expect(JSON.stringify(response)).toContain('30 22 button 打开')
    }
    expect((await answer(approval)).status).toBe(409)
  }
})

it('extends only sandbox_request through a long cold start and preserves the default deadline on reads', async () => {
  vi.useFakeTimers()
  const { gateway, poll, answer } = fixture()
  const run = gateway.invoke('sandbox_request', command, caller)
  await vi.advanceTimersByTimeAsync(1)
  const [ticket] = await poll()
  let complete!: () => void
  dispatch.mockImplementationOnce(() => new Promise(resolve => { complete = () => resolve({ status: 200, body: { stdout: 'ok' } }) }))
  const approved = answer({ confirmationId:ticket.confirmationId, phrase:ticket.phrase, channel:'platform',
    sessionId:caller.sessionRef, decision:'approve' })
  await vi.advanceTimersByTimeAsync(1)
  dispatch.mockImplementationOnce(() => new Promise(() => {}))
  const list = gateway.invoke('sandbox_list', {}, caller)
  await vi.advanceTimersByTimeAsync(1)
  void poll()
  await vi.advanceTimersByTimeAsync(121_000)
  expect(await list).toMatchObject({ ok:false, code:'result_unknown' })
  complete()
  expect((await approved).status).toBe(200)
  expect((await run).ok).toBe(true)
})

it('restricts reads to list and recommendation under the browser identity; rejects self-approval and guessing a pool', async () => {
  const { gateway, poll } = fixture()
  for (const input of [{ ...command, confirmed: true }, { ...command, roles: ['admin'] },
    { action: 'destroy', id: resident, task: 'choose any pool' }, { action: 'list' }]) {
    expect((await gateway.invoke('sandbox_request', input, caller)).ok).toBe(false)
  }
  expect((await gateway.invoke('sandbox_request', command, { ...caller, channel: 'ui' })).ok).toBe(false)
  expect((await gateway.invoke('sandbox_request', command, { ...caller, channel: 'acp', sessionRef: 'other' })).ok).toBe(false)
  expect((await gateway.invoke('sandbox_request', command, { ...caller, userId: 'bob' })).ok).toBe(false)
  expect(dispatch).not.toHaveBeenCalled()
  const list = gateway.invoke('sandbox_list', {}, caller)
  const recommend = gateway.invoke('sandbox_recommend', { task: 'open browser' }, caller)
  await vi.waitFor(async () => {
    expect(await poll()).toEqual([])
    expect(dispatch).toHaveBeenCalledTimes(2)
  }, { interval: 5 })
  expect((await list).ok && (await recommend).ok).toBe(true)
  expect(dispatch.mock.calls.map(([, arg]) => arg)).toEqual([{ action: 'pools' }, { action: 'recommend', task: 'open browser' }])
})

it.each(['revoked', 'rejected', 'cancelled', 'expired'])('never dispatches after review is %s', async reason => {
  const { gateway, review, answer } = fixture()
  const controller = new AbortController()
  const result = gateway.invoke('sandbox_request', command, caller, controller.signal)
  const { approval } = await review()
  if (reason === 'revoked') revision.mockReturnValue('different')
  if (reason === 'cancelled') controller.abort()
  if (reason === 'expired') {
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 121_000)
  }
  if (reason === 'rejected') {
    const { phrase, ...keys } = approval
    expect((await answer({ ...keys, decision: 'reject' })).status).toBe(200)
  }
  expect((await answer(approval)).status).toBe(409)
  if (reason === 'expired') controller.abort()
  expect((await result).ok).toBe(false)
  expect(dispatch).not.toHaveBeenCalled()
})

it('resolves the cluster native caller from the session authority, checking ownership again on approval', async () => {
  const { gateway, chat, review, answer } = fixture('cluster')
  const fact = { session_ref: caller.sessionRef, realm: identity.realm, project_id: identity.projectId,
    owner_user_id: identity.userId, state: 'active' as const, node_id: 'desk', parent_session_ref: '', created_at: 'now' }
  const get = vi.spyOn(SessionOwnerClient.prototype, 'get').mockResolvedValue(fact)
  expect(await chat.nativeCaller({ sessionRef: caller.sessionRef })).toMatchObject({ userId: 'alice', projectId: 'project' })
  await expect(chat.nativeCaller({ ...caller, userId: 'bob' })).rejects.toThrow()
  const controller = new AbortController()
  const result = gateway.invoke('sandbox_request', command, caller, controller.signal)
  const { approval } = await review()
  get.mockResolvedValue({ ...fact, owner_user_id: 'mallory' })
  expect((await answer(approval)).status).toBe(409)
  controller.abort()
  expect((await result).ok).toBe(false)
  expect(dispatch).not.toHaveBeenCalled()
})

it.each([{}, { auto_snapshot: true }])('自动选池时锁定原模板和保存偏好 %j，只在确认后发送快照编号', async preference => {
  const { gateway, review, answer } = fixture()
  const snapshot = 'snap-' + 'a'.repeat(32)
  const command = { action: 'restore', profile: 'project-dev', snapshot, task: 'K8s 恢复项目快照', ...preference }
  dispatch.mockResolvedValueOnce({ status: 200, body: { recommendation: { pool: 'east', profile: 'project-dev' } } })
  const result = gateway.invoke('sandbox_request', command, caller)
  const { approval } = await review()
  expect(dispatch.mock.calls[0]?.[1]).toEqual({ action: 'recommend', intent: 'restore', task: command.task, profile: command.profile, ...preference })
  expect((await answer(approval)).status).toBe(200)
  expect((await result).ok).toBe(true)
  expect(dispatch.mock.calls[1]?.[1]).toEqual({ action: 'restore', pool: 'east', profile: command.profile, snapshot, confirmed: true, ...preference })
})
