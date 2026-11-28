// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatRemoteExecution } from '../src/client/chat-remote-execution.tsx'
import { ApiError } from '../src/client/api.ts'
import { executionKey, executionPayload, type RemoteChatScope, type RemoteRequest, type RemoteTaskLink } from '../src/client/chat-remote-api.ts'
import { writeDraft } from '../src/client/conversation-drafts.ts'
import { CONNECTIONS, selectConnection } from '../src/client/connected-context.ts'

const scope: RemoteChatScope = { kind: 'session', id: 'chat-1', realm: 'realm', userId: 'user', projectId: 'project-1' }
const task = { id: 'task-1', title: 'Run project checks', intent: 'Run project checks', project_id: 'project-1', state: 'RUNNING', assigned_node_id: 'node-1', assignee_worker_id: 'agent:builder' }
const run = { id: 'run-1', task_id: 'task-1', attempt: 1, state: 'RUNNING', worker_id: 'agent:builder', assigned_node_id: 'node-1', session_ref: 'session-remote' }
let container: HTMLDivElement, root: Root
beforeEach(() => { localStorage.clear(); sessionStorage.clear(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); container = document.createElement('div'); document.body.append(container); root = createRoot(container) })
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })
const button = (name: string) => [...container.querySelectorAll('button')].find(el => (el.getAttribute('aria-label') ?? el.textContent) === name)!
const click = async (name: string) => act(async () => { button(name).click() })
const change = async (label: string, value: string) => act(async () => {
  const field = container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value); field.dispatchEvent(new Event('input', { bubbles: true }))
})

function fixture() {
  let created = false, state = 'RUNNING', controlState = 'paused', lost = false, postCount = 0, clusterReady = true, denyPreview = false, linkFailed = false
  const links: RemoteTaskLink[] = []
  const request = vi.fn(async (path: string, init?: RequestInit): Promise<unknown> => {
    if (path === '/lumo/api/collaboration/links' && init?.method === 'POST') {
      if (linkFailed) { linkFailed = false; throw new ApiError(403, {}, 'link denied') }
      const body = JSON.parse(String(init.body))
      const link = { ...body, id: `link-${body.task_id}`, realm: 'realm', created_by: 'user', project_id: 'project-1', title: task.title, created_at: '2026-11-29T00:00:00Z' }
      if (!links.some(row => row.id === link.id)) links.push(link)
      return link
    }
    if (path.startsWith('/lumo/api/collaboration/links?')) { const q = new URL(path, 'http://local').searchParams; return { links: links.filter(link => link.conversation_id === q.get('conversation_id') && link.conversation_kind === q.get('conversation_kind') && link.role_id === q.get('role_id')), next_cursor: '' } }
    if (path.startsWith('/lumo/api/projects/project-1/memories?')) return { memories: [], next_cursor: '' }
    if (path === '/lumo/api/workers') return { workers: [] }
    if (path === '/lumo/api/capabilities') return { clusterReady }
    if (path.startsWith('/lumo/api/projects/directory')) return { viewer: { realm: 'realm', userId: 'user' }, projects: [{ id: 'project-1', name: 'Project One', status: 'active', yourRole: 'editor' }] }
    if (path === '/lumo/api/scheduler/clusters') return { clusters: [{ cluster_id: 'cluster-1', realm: 'realm', state: 'healthy' }] }
    if (path === '/lumo/api/delegations/preview') { if (denyPreview) throw new ApiError(403, { error: 'denied' }, 'denied'); return { candidates: [{ worker_id: 'agent:builder', display_name: 'Builder', eligible: true, rationale: ['项目允许'] }, { worker_id: 'agent:offline', display_name: 'Offline', eligible: false, rationale: [] }] } }
    if (path === '/lumo/api/delegations' && init?.method === 'POST') { postCount++; created = true; if (lost && postCount === 1) throw new TypeError('response lost'); return { task: { ...task, state }, run: { ...run, state } } }
    if (path === '/lumo/api/delegations/task-1') { if (!created) throw new Error('not created'); return { ...task, state } }
    if (path === '/lumo/api/tasks/task-1/runs') return { runs: [{ ...run, state }] }
    if (path === '/lumo/api/tasks/task-1/runs/run-1/result') { if (state !== 'COMPLETED') throw new ApiError(404, {}, 'pending'); return { task_id: task.id, run_id: run.id, state: 'COMPLETED', summary: 'Checks passed', output: '42 tests passed' } }
    if (path === '/lumo/api/tasks/task-1/runs/run-1/artifacts') return { artifacts: state === 'COMPLETED' ? [{ id: 'artifact-1', name: 'report.txt' }] : [] }
    if (path === '/lumo/api/sessions/session-remote/control') {
      if (init?.method === 'POST') controlState = JSON.parse(String(init.body)).command === 'resume' ? 'running' : 'paused'
      return { session_ref: 'session-remote', registered: true, state: controlState, base_state: 'running', revision: 2, available: [{ command: controlState === 'paused' ? 'resume' : 'pause', available: true, no_op: false, reason: '' }], queue: null }
    }
    if (path === '/lumo/api/delegations/task-1/cancel') { state = 'CANCELLING'; return { ...task, state } }
    throw new Error(`unexpected ${path}`)
  })
  return { request: request as typeof request & RemoteRequest, complete: () => { state = 'COMPLETED' }, failLink: () => { linkFailed = true }, loseResponse: () => { lost = true }, unavailable: () => { clusterReady = false }, deny: () => { denyPreview = true }, created: () => created }
}

describe('chat remote execution', () => {
  it('submits an explicit governed task and reads real paused state, completion and artifact content links', async () => {
    vi.useFakeTimers(); const f = fixture()
    await act(async () => root.render(<ChatRemoteExecution scope={scope} initialTask="Run project checks" request={f.request} />))
    expect(f.created()).toBe(false)
    await click('识别受管执行者')
    const select = container.querySelector<HTMLSelectElement>('[aria-label="远程受管执行者"]')!
    expect(select.value).toBe('agent:builder'); expect(select.options[2]?.disabled).toBe(true)
    await click('提交远程任务')
    const post = f.request.mock.calls.find(([path, init]) => path === '/lumo/api/delegations' && init?.method === 'POST')!
    expect(JSON.parse(String(post[1]?.body))).toMatchObject({ intent: 'Run project checks', project_id: 'project-1', assignee_worker_id: 'agent:builder', auto_assign: false, schedule: { requires: [{ key: 'subagent' }] } })
    expect(new Headers(post[1]?.headers).get('Idempotency-Key')).toBeTruthy()
    const status = container.querySelector('[aria-label="远程任务状态"]')!
    expect(status.textContent).toContain('已暂停'); expect(status.textContent).toContain('node-1'); expect(status.textContent).not.toContain('执行中')
    await click('恢复')
    expect(container.querySelector('[aria-label="远程任务状态"]')?.textContent).toContain('执行中')
    f.complete(); await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(container.textContent).toContain('Checks passed')
    expect(container.querySelector('a[download="report.txt"]')?.getAttribute('href')).toBe('/lumo/api/tasks/task-1/runs/run-1/artifacts/artifact-1/content')
    expect(container.textContent).toContain('task-1')
  })
  it('keeps the same persisted idempotency receipt across a lost response and remount', async () => {
    const f = fixture(); f.loseResponse()
    await act(async () => root.render(<ChatRemoteExecution scope={scope} initialTask="Run project checks" request={f.request} />))
    await click('识别受管执行者'); await click('提交远程任务')
    expect(container.textContent).toContain('上次提交尚待确认')
    await act(async () => root.render(<div />))
    await act(async () => root.render(<ChatRemoteExecution scope={scope} request={f.request} />))
    await click('核对上次提交')
    const writes = f.request.mock.calls.filter(([path]) => path === '/lumo/api/delegations')
    expect(writes).toHaveLength(2)
    expect(writes[0]?.[1]?.body).toBe(writes[1]?.[1]?.body)
    expect(new Headers(writes[0]?.[1]?.headers).get('Idempotency-Key')).toBe(new Headers(writes[1]?.[1]?.headers).get('Idempotency-Key'))
    expect(container.textContent).toContain('task-1'); expect(container.textContent).not.toContain('上次提交尚待确认')
  })
  it('fails closed when the current environment or delegation permission is unavailable', async () => {
    const f = fixture(); f.unavailable()
    await act(async () => root.render(<ChatRemoteExecution scope={scope} initialTask="Run checks" request={f.request} />))
    expect(container.textContent).toContain('远程执行不可用'); expect(button('提交远程任务')).toBeUndefined()
    const g = fixture(); g.deny()
    await act(async () => root.render(<ChatRemoteExecution key="permission" scope={scope} initialTask="Run checks" request={g.request} />))
    await click('识别受管执行者')
    expect(container.textContent).toContain('当前账号没有此远程执行权限'); expect(g.created()).toBe(false)
  })
  it('will not dispatch if its retry receipt cannot be persisted', async () => {
    const f = fixture()
    await act(async () => root.render(<ChatRemoteExecution scope={scope} initialTask="Run checks" request={f.request} />))
    await click('识别受管执行者')
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    await click('提交远程任务')
    expect(f.created()).toBe(false); expect(container.textContent).toContain('任务尚未提交')
  })
  it('does not leak remote task history to another conversation or role', async () => {
    const f = fixture(); f.loseResponse()
    const room: RemoteChatScope = { ...scope, kind: 'room', id: 'room-1' }
    writeDraft(executionKey(room, 'role-a'), 'submission', { key: 'receipt-a', body: executionPayload('Run checks', 'project-1', 'agent:builder') })
    await act(async () => root.render(<ChatRemoteExecution scope={room} roles={[{ id: 'role-a', name: 'A' }, { id: 'role-b', name: 'B' }]} selectedRoleId="role-a" request={f.request} />))
    expect(button('核对上次提交')).toBeTruthy()
    await act(async () => root.render(<ChatRemoteExecution scope={room} roles={[{ id: 'role-a', name: 'A' }, { id: 'role-b', name: 'B' }]} selectedRoleId="role-b" request={f.request} />))
    expect(button('核对上次提交')).toBeUndefined()
    await act(async () => root.render(<ChatRemoteExecution scope={{ ...scope, id: 'other-chat' }} request={f.request} />))
    expect(container.querySelector('[aria-label="选择远程任务"]')).toBeNull()
  })
  it('does not turn role instructions alone into an executable user task', async () => {
    const f = fixture()
    await act(async () => root.render(<ChatRemoteExecution scope={{ ...scope, kind: 'room' }} roles={[{ id: 'role-a', name: 'Builder', instruction: 'Build and deploy services' }]} selectedRoleId="role-a" request={f.request} />))
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="远程任务内容"]')?.value).toBe('')
    expect(button('识别受管执行者').disabled).toBe(true)
    expect(f.created()).toBe(false)
  })
  it('keeps search focus and the task draft while refreshing project pages', async () => {
    const f = fixture(); let resolveSearch: (value: unknown) => void = () => {}
    const request: RemoteRequest = <T,>(path: string, init?: RequestInit) => path.includes('&q=next') ? new Promise<T>(resolve => { resolveSearch = value => resolve(value as T) }) : f.request<T>(path, init)
    await act(async () => root.render(<ChatRemoteExecution scope={scope} initialTask="Keep this task" request={request} />))
    const search = container.querySelector<HTMLInputElement>('[aria-label="搜索远程执行项目"]')!; search.focus()
    await change('搜索远程执行项目', 'next')
    expect(document.activeElement).toBe(search)
    expect(container.querySelector('[aria-label="搜索远程执行项目"]')).toBe(search)
    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="远程任务内容"]')?.value).toBe('Keep this task')
    await act(async () => resolveSearch({ viewer: { realm: 'realm', userId: 'user' }, projects: [{ id: 'project-2', name: 'Next', status: 'active', yourRole: 'editor' }], hasMore: true }))
    expect(document.activeElement).toBe(search)
    expect(container.querySelector<HTMLSelectElement>('[aria-label="远程执行项目"]')?.value).toBe('project-1')
  })
  it('reads server history beyond fifty entries and ignores browser task caches', async () => {
    const f = fixture()
    writeDraft(executionKey(scope, ''), 'tasks', [{ taskId: 'private-stale', title: 'Local secret' }])
    const links = Array.from({ length: 55 }, (_, i) => ({ id: `link-${i}`, task_id: `task-${i}`, title: `Task ${i}`, realm: scope.realm, created_by: scope.userId, project_id: 'project-1', conversation_kind: scope.kind, conversation_id: scope.id, role_id: '', created_at: '2026-11-29T00:00:00Z' }))
    const request: RemoteRequest = async <T,>(path: string, init?: RequestInit) => path.startsWith('/lumo/api/collaboration/links?') ? { links: path.includes('cursor=older') ? links.slice(50) : links.slice(0, 50), next_cursor: path.includes('cursor=older') ? '' : 'older' } as T : f.request<T>(path, init)
    await act(async () => root.render(<ChatRemoteExecution scope={scope} request={request} />))
    expect(container.textContent).not.toContain('Local secret')
    expect(container.querySelector<HTMLSelectElement>('[aria-label="选择远程任务"]')!.options).toHaveLength(50)
    await click('更早任务')
    expect(container.querySelector<HTMLSelectElement>('[aria-label="选择远程任务"]')!.options).toHaveLength(55)
  })
  it('retains the original receipt if task creation succeeds but its durable link is rejected', async () => {
    const f = fixture(); f.failLink()
    await act(async () => root.render(<ChatRemoteExecution scope={scope} initialTask="Run checks" request={f.request} />))
    await click('识别受管执行者'); await click('提交远程任务')
    expect(f.created()).toBe(true); expect(button('核对上次提交')).toBeTruthy()
    await click('核对上次提交')
    const writes = f.request.mock.calls.filter(([path]) => path === '/lumo/api/delegations')
    expect(new Headers(writes[0]?.[1]?.headers).get('Idempotency-Key')).toBe(new Headers(writes[1]?.[1]?.headers).get('Idempotency-Key'))
    expect(button('核对上次提交')).toBeUndefined()
    expect(container.querySelector('[aria-label="选择远程任务"]')).not.toBeNull()
  })
  it('isolates same-name accounts on separate servers and clears rejected server histories', async () => {
    const f = fixture(), first = { ...scope, connectionId: 'a'.repeat(64) }, second = { ...scope, connectionId: 'b'.repeat(64) }
    writeDraft(executionKey(first, ''), 'submission', { key: 'server-a-only', body: executionPayload('private A', 'project-1', 'agent:builder') })
    await act(async () => root.render(<ChatRemoteExecution scope={first} request={f.request} />))
    expect(container.textContent).toContain('private A')
    await act(async () => root.render(<ChatRemoteExecution scope={second} request={f.request} />))
    expect(container.textContent).not.toContain('private A')
    expect(button('核对上次提交')).toBeUndefined()
  })
  it.each(['user:user', 'user:another', 'agent:builder'])('routes native local approvals only for the current server human worker: %s', async workerId => {
    const f = fixture(), connectionId = 'a'.repeat(64), prefix = `${CONNECTIONS}/${connectionId}`
    const sessionScope = { realm: 'local', userId: 'local-user', projectId: `connected:${'c'.repeat(64)}` }
    let answered = false
    const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
      let value: unknown
      if (path === prefix) value = { id: connectionId, name: 'Server', origin: 'https://server.example', authenticated: true, account: { realm: scope.realm, userId: scope.userId, roles: [], displayName: 'User', username: 'user' } }
      else if (path === `${prefix}/runner/executions/answer`) { answered = true; value = { ok: true } }
      else if (path.startsWith(`${prefix}/runner/executions?`)) value = { identity: { realm: sessionScope.realm, userId: sessionScope.userId }, executions: [{ taskId: task.id, runId: run.id, attempt: 1, projectId: task.project_id, title: task.title, phase: 'running', sessionScope, sessionId: 'local-session', engineId: 'codex', events: [], asks: answered ? [] : [{ id: 'native-ask', status: 'pending', realm: sessionScope.realm, requester_user_id: sessionScope.userId, project_id: sessionScope.projectId, source: { session_ref: 'local-session' }, title: 'Codex 请求权限：Write report', options: [{ id: 'native-allow', label: 'Yes', permissionKind: 'allow_once' }] }] }] }
      else {
        if (!path.startsWith(`${prefix}/api/`)) throw new Error(`Unexpected local request ${path}`)
        const remotePath = `/lumo/api/${path.slice(`${prefix}/api/`.length)}`
        if (remotePath.startsWith('/lumo/api/collaboration/links?')) value = { links: [{ id: 'link-1', task_id: task.id, title: task.title, realm: scope.realm, created_by: scope.userId, project_id: task.project_id, conversation_kind: scope.kind, conversation_id: scope.id, role_id: '', created_at: '2026-11-29T00:00:00Z' }], next_cursor: '' }
        else if (remotePath === '/lumo/api/delegations/task-1') value = { ...task, assignee_worker_id: workerId }
        else if (remotePath === '/lumo/api/tasks/task-1/runs') value = { runs: [{ ...run, worker_id: workerId }] }
        else value = await f.request(remotePath, init)
      }
      return new Response(JSON.stringify(value), { status: 200 })
    })
    vi.stubGlobal('fetch', fetcher); selectConnection(connectionId)
    await act(async () => root.render(<ChatRemoteExecution scope={{ ...scope, realm: 'local', userId: 'local-user' }} />))
    if (workerId === 'user:user') {
      expect(container.querySelector('[aria-label="本机任务执行"]')?.textContent).toContain('Write report')
      await click('允许一次')
      const answer = fetcher.mock.calls.find(([path]) => path === `${prefix}/runner/executions/answer`)!
      expect(JSON.parse(String(answer[1]?.body))).toEqual({ taskId: task.id, runId: run.id, askId: 'native-ask', value: 'native-allow' })
      expect(new Headers(answer[1]?.headers).get('x-lumo-connection-request')).toBe('1')
      expect(container.textContent).not.toContain('Write report')
    } else {
      expect(container.querySelector('[aria-label="本机任务执行"]')).toBeNull()
      expect(fetcher.mock.calls.some(([path]) => path.startsWith(`${prefix}/runner/executions`))).toBe(false)
    }
  })
})
