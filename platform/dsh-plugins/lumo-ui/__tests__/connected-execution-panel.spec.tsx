// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ConnectedExecutionPanel } from '../src/client/connected-execution-panel.tsx'
import { CONNECTIONS } from '../src/client/connected-context.ts'
import { ApiError } from '../src/client/api.ts'
import type { RemoteRequest } from '../src/client/chat-remote-api.ts'

let host: HTMLDivElement, root: Root
const props = { connectionId: 'a'.repeat(64), taskId: 'task', runId: 'run', attempt: 1, projectId: 'project' }
const sessionScope = { realm: 'local', userId: 'local-user', projectId: `connected:${'c'.repeat(64)}` }
const ask = { id: 'ask-1', status: 'pending', realm: 'local', requester_user_id: 'local-user', project_id: sessionScope.projectId, title: 'Codex 请求权限：Write report', detail: '{"path":"report.md"}', source: { session_ref: 'session-1' }, options: [{ id: 'yes-once', label: 'Yes', permissionKind: 'allow_once' }, { id: 'no', label: 'No', permissionKind: 'reject_once' }] }
const execution = { taskId: 'task', runId: 'run', attempt: 1, projectId: 'project', sessionScope, title: 'Build report', sessionId: 'session-1', engineId: 'codex', phase: 'running', asks: [ask], events: [{ seq: 1, event: { type: 'message.chunk', sessionId: 'session-1', role: 'agent', text: 'Reading project rules' } }] }
const page = () => ({ identity: { realm: 'local', userId: 'local-user' }, executions: [structuredClone(execution)] })
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); host = document.createElement('div'); document.body.append(host); root = createRoot(host) })
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.useRealTimers() })

it('shows native permission options and answers only the mapped task and run', async () => {
  let answered = false
  const request = vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'POST') { answered = true; return { answered: true } }
    const value = page(); if (answered) value.executions[0]!.asks = []
    return value
  }) as unknown as RemoteRequest & ReturnType<typeof vi.fn>
  await act(async () => root.render(<ConnectedExecutionPanel {...props} request={request} />))
  expect(host.textContent).toContain('等待本机授权'); expect(host.textContent).toContain('Reading project rules')
  await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === '允许一次')!.click())
  const post = request.mock.calls.find(([, init]) => init?.method === 'POST')!
  expect(post[0]).toBe(`${CONNECTIONS}/${props.connectionId}/runner/executions/answer`)
  expect(JSON.parse(post[1].body)).toEqual({ taskId: 'task', runId: 'run', askId: 'ask-1', value: 'yes-once' })
  expect(host.textContent).not.toContain('等待本机授权')
})

it.each(['project', 'session', 'account', 'attempt'])('refuses a mismatched %s instead of exposing its permission control', async field => {
  const value = page(), record = value.executions[0]!
  if (field === 'project') record.projectId = 'foreign'
  if (field === 'session') record.asks[0]!.source.session_ref = 'foreign'
  if (field === 'account') record.asks[0]!.requester_user_id = 'foreign'
  if (field === 'attempt') record.attempt = 2
  const request = (async () => value) as RemoteRequest
  await act(async () => root.render(<ConnectedExecutionPanel {...props} request={request} />))
  expect(host.textContent).toContain('不匹配'); expect(host.textContent).not.toContain('Write report')
  expect([...host.querySelectorAll('button')].some(button => button.textContent === '允许一次')).toBe(false)
})

it('removes execution details and pending asks when authority is revoked', async () => {
  vi.useFakeTimers(); let revoked = false
  const request = (async () => { if (revoked) throw new ApiError(403, {}, 'Project authorization revoked'); return page() }) as RemoteRequest
  await act(async () => root.render(<ConnectedExecutionPanel {...props} request={request} />))
  expect(host.textContent).toContain('Write report'); revoked = true
  await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
  expect(host.textContent).not.toContain('Write report'); expect(host.textContent).not.toContain('Reading project rules')
  expect(host.textContent).toContain('Project authorization revoked')
})

it('ignores an old response after switching servers', async () => {
  let resolveOld: (value: unknown) => void = () => {}
  const request: RemoteRequest = <T,>(path: string) => path.includes(props.connectionId) ? new Promise<T>(resolve => { resolveOld = value => resolve(value as T) }) : Promise.resolve({ identity: { realm: 'local', userId: 'local-user' }, executions: [] } as T)
  await act(async () => root.render(<ConnectedExecutionPanel {...props} request={request} />))
  await act(async () => root.render(<ConnectedExecutionPanel {...props} connectionId={'b'.repeat(64)} request={request} />))
  await act(async () => resolveOld(page()))
  expect(host.textContent).not.toContain('Write report'); expect(host.textContent).not.toContain('Reading project rules')
})

it('rejects an ask from another connection even when both remote projects have the same ID', async () => {
  const value = page()
  value.executions[0]!.sessionScope.projectId = `connected:${'d'.repeat(64)}`
  const request = (async () => value) as RemoteRequest
  await act(async () => root.render(<ConnectedExecutionPanel {...props} connectionId={'b'.repeat(64)} request={request} />))
  expect(host.textContent).toContain('不匹配'); expect(host.textContent).not.toContain('Write report')
})

it('keeps native and shared approvals usable while displaying a shared-source warning', async () => {
  const answered = new Set<string>()
  const request = vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'POST') { answered.add(JSON.parse(String(init.body)).askId); return { ok: true } }
    const value = page(), record = value.executions[0]!
    const shared = { ...ask, id: 'run:dual-123', title: '共享插件请求执行', options: [{ id: 'approve_once', label: '允许本次' }] }
    return { ...value, executions: [{ ...record, asks: [...record.asks, shared].filter(item => !answered.has(item.id)), warnings: ['连接器审批暂时不可用，请刷新重试'] }] }
  }) as unknown as RemoteRequest & ReturnType<typeof vi.fn>
  await act(async () => root.render(<ConnectedExecutionPanel {...props} request={request} />))
  expect(host.querySelector('[role="status"]')?.textContent).toContain('连接器审批暂时不可用')
  expect(host.textContent).toContain('Write report'); expect(host.textContent).toContain('共享插件请求执行')
  await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === '允许本次')!.click())
  expect(host.textContent).not.toContain('共享插件请求执行')
  expect(host.textContent).toContain('Write report')
  await act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === '允许一次')!.click())
  expect(request.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(init.body))).toEqual([
    { taskId: 'task', runId: 'run', askId: 'run:dual-123', value: 'approve_once' },
    { taskId: 'task', runId: 'run', askId: 'ask-1', value: 'yes-once' },
  ])
})
