// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { OpenDesignDock } from '../src/client/conversation-dock.tsx'
import { TaskSourceConfirmation } from '../src/client/task-source-confirmation.tsx'
import { AcpSessionPanel } from '../src/client/acp-session-panel.tsx'
import { RoleRoomConversation } from '../src/client/role-room-conversation.tsx'

const request = () => ({
  sessionId: 'abc', channel: 'acp', confirmationId: 'preview', target: 'Kubernetes · staging · team-a', label: '扩缩容',
  action: 'scale', phrase: '确认 123456', input: { name: 'store', replicas: '4' }, labels: { name: '资源', replicas: '期望副本数' },
  expiresAt: Date.now() + 120_000,
})
const pending = (...previews: object[]) => Response.json({ previews })
const query = () => screen.queryByRole('alertdialog')
const approve = () => screen.getByRole('button', { name: '确认执行' }) as HTMLButtonElement
const input = () => screen.getByLabelText('确认短语')
const renderAcp = () => render(<TaskSourceConfirmation channel="acp" sessionIds={['abc']} />)
const mock = () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  return fetch
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

it('only asks the native owner of the running session, outside the composer and without editing its draft', async () => {
  const fetch = mock()
  const item = { ...request(), channel: 'platform' }
  fetch.mockResolvedValueOnce(pending(request(), item))
  const actions = { setDraft: vi.fn(), submit: vi.fn() }
  const dock = (running: boolean) => <OpenDesignDock {...{
    input: { draft: '未发送' }, inputActions: actions, sessionId: item.sessionId, session: { running },
  } as unknown as ComponentProps<typeof OpenDesignDock>} />
  const view = render(dock(false))
  expect(fetch).not.toHaveBeenCalled()
  view.rerender(dock(true))
  const dialog = await screen.findByRole('alertdialog')
  expect(view.container.contains(dialog)).toBe(false)
  expect(fetch.mock.calls[0]![0]).toBe('/lumo/api/task-sources/chat/pending')
  expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ channel: 'platform', sessionIds: ['abc'] })
  expect(screen.getByText(item.target)).toBeTruthy()
  expect(screen.getByText('期望副本数')).toBeTruthy()
  expect(screen.getByText('4')).toBeTruthy()
  expect(screen.getByText('store')).toBeTruthy()
  expect(approve().disabled).toBe(true)
  expect(fireEvent.paste(input())).toBe(false)
  expect(fireEvent.drop(input())).toBe(false)
  fireEvent.change(input(), { target: { value: '确认' } })
  fireEvent.click(approve())
  expect(fetch).toHaveBeenCalledOnce()
  fireEvent.change(input(), { target: { value: item.phrase } })
  let resolve!: (response: Response) => void
  fetch.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done }))
  const button = approve()
  fireEvent.click(button)
  fireEvent.click(button)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(fetch.mock.calls[1]![0]).toBe('/lumo/api/task-sources/chat/answer')
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({
    channel: 'platform', sessionId: item.sessionId, confirmationId: item.confirmationId, decision: 'approve', phrase: item.phrase,
  })
  await act(async () => resolve(Response.json({ message: '成功' })))
  expect(query()).toBeNull()
  expect(actions.setDraft).not.toHaveBeenCalled()
  expect(actions.submit).not.toHaveBeenCalled()
})

it('filters malformed, foreign and expired requests, names the active room member and allows explicit rejection', async () => {
  const fetch = mock(), item = request()
  fetch.mockResolvedValueOnce(pending({ ...item, sessionId: 'wrong', label: 'wrong' }, { ...item, label: 'expired', expiresAt: 0 },
    { ...item, channel: 'platform', label: 'other' }, { ...item, phrase: '', label: 'missing' }, item))
    .mockResolvedValueOnce(Response.json({ message: '已拒绝' }))
  render(<TaskSourceConfirmation channel="acp" sessionIds={['def', 'abc', 'def']} member={id => id === 'abc' ? '部署助手' : '其他'} />)
  await screen.findByRole('alertdialog', { name: /扩缩容/u })
  expect(screen.getByText('部署助手')).toBeTruthy()
  expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ channel: 'acp', sessionIds: ['abc', 'def'] })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '拒绝' })) })
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({
    channel: 'acp', sessionId: 'abc', confirmationId: item.confirmationId, decision: 'reject',
  })
  expect(query()).toBeNull()
})

it('shows exact sandbox code and sends only the single-use review to the sandbox answer route', async () => {
  const fetch = mock()
  const code = JSON.stringify('print("1 < 2")\nprint("done")')
  const item = { ...request(), sandbox: true, target: 'demo · alice · gpu', label: '运行代码', action: 'run',
    input: { code, profile: '"gpu-python"' }, labels: { code: '代码', profile: '模板' } }
  fetch.mockResolvedValueOnce(pending(item)).mockResolvedValueOnce(Response.json({ ok:true }))
  renderAcp()
  await screen.findByRole('alertdialog', { name:/运行代码/u })
  expect(screen.getByText(code)).toBeTruthy()
  expect(screen.getByText('"gpu-python"')).toBeTruthy()
  expect(approve().disabled).toBe(true)
  fireEvent.change(input(), { target: { value: item.phrase } })
  await act(async () => { fireEvent.click(approve()) })
  expect(fetch.mock.calls[1]![0]).toBe('/lumo/api/sandboxes/chat/answer')
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({
    channel:'acp', sessionId:item.sessionId, confirmationId:item.confirmationId, decision:'approve', phrase:item.phrase,
  })
})

it('unmounts the approval immediately when the session changes and ignores old responses', async () => {
  const fetch = mock()
  let resolve!: (value: Response) => void
  fetch.mockResolvedValueOnce(pending(request()))
    .mockImplementationOnce(() => new Promise<Response>(done => { resolve = done }))
    .mockResolvedValueOnce(pending())
  const view = renderAcp()
  await screen.findByRole('alertdialog')
  fireEvent.change(input(), { target: { value: request().phrase } })
  view.rerender(<TaskSourceConfirmation channel="acp" sessionIds={['def']} />)
  expect(query()).toBeNull()
  view.rerender(<TaskSourceConfirmation channel="platform" sessionIds={['def']} />)
  await act(async () => resolve(pending({ ...request(), sessionId: 'def' })))
  expect(query()).toBeNull()
  expect(fetch.mock.calls[1]![1].signal.aborted).toBe(true)
  expect(fetch.mock.calls.every(([url]) => url.endsWith('/pending'))).toBe(true)
})

it('does not poll a hidden tab and discards expired previews without a submission', async () => {
  vi.useFakeTimers()
  const fetch = mock()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  fetch.mockResolvedValueOnce(pending({ ...request(), expiresAt: Date.now() + 1000 }))
  renderAcp()
  expect(fetch).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  await act(async () => { fireEvent(document, new Event('visibilitychange')) })
  expect(query()).toBeTruthy()
  await act(async () => { await vi.advanceTimersByTimeAsync(1001) })
  expect(query()).toBeNull()
  expect(fetch).toHaveBeenCalledOnce()
})

it('never retries an uncertain decision or redisplays its in-flight preview', async () => {
  const fetch = mock()
  fetch.mockResolvedValueOnce(pending(request())).mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(pending(request()))
  renderAcp()
  await screen.findByRole('alertdialog')
  fireEvent.change(input(), { target: { value: request().phrase } })
  fireEvent.click(approve())
  await screen.findByRole('alert')
  await act(async () => { fireEvent(window, new Event('focus')) })
  expect(query()).toBeNull()
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/answer'))).toHaveLength(1)
})

it('tracks live ACP start and end events while the active session remains selected', async () => {
  const identity = { realm: 'r', userId: 'u' }
  const session = { ...identity, id: 'abc', cwd: '/workspace', state: 'idle', engineId: 'codex' }
  let stream: EventTarget | undefined
  vi.stubGlobal('EventSource', class extends EventTarget {
    constructor() { super(); stream = this }
    close() {}
  })
  const fetch = mock().mockImplementation(async (path: string) => {
    if (path.endsWith('/pending')) return pending(request())
    if (path.endsWith('/engines')) return Response.json({ engines: [{ id: 'codex', label: 'Codex', available: true }] })
    if (path.endsWith('/sessions')) return Response.json({ identity, sessions: [session] })
    if (path.includes('/asks')) return Response.json({ asks: [] })
    if (path.includes('/history')) return Response.json({ seq: 0, events: [] })
    return Response.json({ session })
  })
  render(<AcpSessionPanel initialSessionId="abc" hideHistory />)
  await waitFor(() => expect(stream).toBeTruthy())
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/pending'))).toBe(false)
  const emit = (type: string, lastEventId: string) => act(async () => {
    stream!.dispatchEvent(new MessageEvent('session', { data: JSON.stringify({ type, sessionId: 'abc' }), lastEventId }))
  })
  await emit('turn.started', '1')
  expect(query()).toBeTruthy()
  await emit('turn.ended', '2')
  expect(query()).toBeNull()
})

it('connects a busy multi-agent room to its live member approvals', async () => {
  const fetch = mock().mockImplementation(async (path: string) => path.endsWith('/pending') ? pending(request()) : Response.json({}))
  const room = {
    id: 'room', realm: 'r', userId: 'u', name: '测试项目', cwd: '/workspace', coordinatorId: 'ops', createdAt: new Date().toISOString(),
    turns: [], sessionStates: { ops: 'running', other: 'idle' }, busy: true,
    roles: [
      { id: 'ops', name: '运维助手', instruction: '运维', engineId: 'codex', sessionId: 'abc' },
      { id: 'other', name: '调度助手', instruction: '调度', engineId: 'codex', sessionId: 'def' },
    ],
  }
  render(<RoleRoomConversation room={room} asks={[]} busy={false} send={vi.fn()} action={vi.fn()} answer={vi.fn()} />)
  const dialog = await screen.findByRole('alertdialog')
  expect(dialog.textContent).toContain('运维助手')
  const polls = fetch.mock.calls.filter(([url]) => url.endsWith('/pending'))
  expect(polls).toHaveLength(1)
  expect(JSON.parse(polls[0]![1].body)).toEqual({ channel: 'acp', sessionIds: ['abc', 'def'] })
})
