// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectMemoryPanel } from '../src/client/project-memory-panel.tsx'
import { ApiError } from '../src/client/api.ts'
import type { ExecutionSnapshot, RemoteRequest } from '../src/client/chat-remote-api.ts'

let host: HTMLDivElement, root: Root
const scope = { kind: 'session' as const, id: 'chat', realm: 'team', userId: 'alice' }
const snapshot: ExecutionSnapshot = { task: { id: 'task', title: 'Test delivery', intent: 'Deliver', project_id: 'project', state: 'COMPLETED', business_state: 'AWAITING_REVIEW', assignee_worker_id: 'agent:author' }, runs: [], run: { id: 'run', attempt: 1, state: 'COMPLETED', worker_id: 'agent:author' }, result: { task_id: 'task', run_id: 'run', state: 'COMPLETED', summary: 'Reusable knowledge' }, artifacts: [{ id: 'artifact', name: 'report.md' }], resultError: '', artifactError: '', controlError: '' }
beforeEach(() => { localStorage.clear(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); host = document.createElement('div'); document.body.append(host); root = createRoot(host) })
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.useRealTimers() })
const button = (name: string) => [...host.querySelectorAll('button')].find(value => (value.getAttribute('aria-label') ?? value.textContent) === name)!
const click = (name: string) => act(async () => { button(name).click() })
const select = (name: string, value: string) => act(async () => { const field = host.querySelector<HTMLSelectElement>(`[aria-label="${name}"]`)!; field.value = value; field.dispatchEvent(new Event('change', { bubbles: true })) })
function fixture() {
  let state = 'published', revision = 1, denied = false
  const memory = { id: 'memory', realm: 'team', project_id: 'project', space_id: 'space', task_id: 'task', run_id: 'run', title: 'Knowledge', text: 'Reviewed instructions', source_sha256: 'a'.repeat(64), author: 'alice', updated_at: '2026-11-29T00:00:00Z' }
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/lumo/api/projects/project/spaces') return { spaces: [{ spaceId: 'space', name: 'Team memory' }] }
    if (path === '/lumo/api/workers') return { workers: [{ worker_id: 'agent:author', worker_kind: 'agent', display_name: 'Author', status: 'active', eligible: true }, { worker_id: 'agent:reviewer', worker_kind: 'agent', display_name: 'Reviewer', status: 'active', eligible: true }] }
    if (path.startsWith('/lumo/api/projects/project/memories?')) return { memories: new URL(path, 'http://local').searchParams.get('state') === state ? [{ ...memory, state, revision }] : [], next_cursor: '' }
    if (init?.method === 'POST') {
      if (denied) throw new ApiError(403, { error: 'current project Space permission required' }, 'forbidden')
      const body = JSON.parse(String(init.body))
      if (path.endsWith('/publish')) { expect(body.expected_revision).toBe(revision); state = 'published'; revision++ }
      else if (path.endsWith('/withdraw')) { expect(body.expected_revision).toBe(revision); expect(body.reason).toBe('Outdated'); state = 'withdrawn'; revision++ }
      else state = 'candidate'
      return { ...memory, ...(body.artifact_id ? { artifact_id: body.artifact_id } : {}), state, revision }
    }
    throw Error(`unexpected ${path}`)
  })
  return { request: request as typeof request & RemoteRequest, candidate: () => { state = 'candidate' }, deny: () => { denied = true } }
}
it('creates an artifact-backed candidate without publishing or impersonating its owner', async () => {
  const f = fixture()
  await act(async () => root.render(<ProjectMemoryPanel request={f.request} scope={scope} projectId="project" snapshot={snapshot} onOpenTask={vi.fn()} />))
  await click('从产出创建候选'); await select('记忆来源产出', 'artifact')
  await act(async () => host.querySelector('form[aria-label="创建项目记忆候选"]')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  const post = f.request.mock.calls.find(([, init]) => init?.method === 'POST')!
  expect(post[0]).toBe('/lumo/api/projects/project/memories')
  expect(JSON.parse(String(post[1]!.body))).toEqual({ request_key: expect.any(String), task_id: 'task', run_id: 'run', artifact_id: 'artifact', space_id: 'space', title: 'Test delivery', text: 'Reusable knowledge' })
  expect(button('发布').disabled).toBe(true)
  expect(host.textContent).toContain('候选已保存')
  const reviewers = host.querySelector<HTMLSelectElement>('[aria-label="审核 Agent"]')!
  expect([...reviewers.options].map(value => value.value)).toEqual(['', 'agent:reviewer'])
})
it('publishes only after DONE and surfaces server permission rejection without changing the record', async () => {
  const f = fixture(); f.candidate(); f.deny()
  await act(async () => root.render(<ProjectMemoryPanel request={f.request} scope={scope} projectId="project" snapshot={{ ...snapshot, task: { ...snapshot.task, business_state: 'DONE' } }} onOpenTask={vi.fn()} />))
  await select('项目记忆状态', 'candidate'); await click('发布')
  expect(host.textContent).toContain('current project Space permission required')
  expect(host.querySelector<HTMLSelectElement>('[aria-label="项目记忆状态"]')!.value).toBe('candidate')
  expect(f.request.mock.calls.find(([path]) => path.endsWith('/publish'))?.[1]?.body).toBe(JSON.stringify({ expected_revision: 1 }))
})
it('withdraws an exact revision with a required reason', async () => {
  const f = fixture()
  await act(async () => root.render(<ProjectMemoryPanel request={f.request} scope={scope} projectId="project" snapshot={snapshot} onOpenTask={vi.fn()} />))
  await click('撤回'); expect(button('确认撤回').disabled).toBe(true)
  await act(async () => { const input = host.querySelector<HTMLInputElement>('[aria-label="记忆撤回原因"]')!; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Outdated'); input.dispatchEvent(new Event('input', { bubbles: true })) })
  await act(async () => host.querySelector('.lumo-memory-entry form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(host.textContent).toContain('项目记忆已撤回')
  expect(host.querySelector<HTMLSelectElement>('[aria-label="项目记忆状态"]')!.value).toBe('withdrawn')
})
it('rejects a memory page from a different account realm instead of showing its text', async () => {
  const request = (async () => ({ memories: [{ id: 'memory', realm: 'other', project_id: 'project', space_id: 'space', task_id: 'task', run_id: 'run', title: 'Private foreign title', text: 'Secret', state: 'published', revision: 1 }], next_cursor: '' })) as RemoteRequest
  await act(async () => root.render(<ProjectMemoryPanel request={request} scope={scope} projectId="project" snapshot={{ ...snapshot, result: undefined, run: undefined }} onOpenTask={vi.fn()} />))
  expect(host.textContent).toContain('项目记忆响应与当前范围不匹配'); expect(host.textContent).not.toContain('Private foreign title')
})

it('removes previously visible memory after its Space permission is revoked while the task stays readable', async () => {
  vi.useFakeTimers()
  const f = fixture(); let revoked = false
  const request: RemoteRequest = async <T,>(path: string, init?: RequestInit) => {
    if (revoked && path.includes('/memories?')) throw new ApiError(403, {}, 'Space access revoked')
    return f.request<T>(path, init)
  }
  await act(async () => root.render(<ProjectMemoryPanel request={request} scope={scope} projectId="project" snapshot={snapshot} onOpenTask={vi.fn()} />))
  expect(host.textContent).toContain('Reviewed instructions')
  revoked = true
  await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
  expect(host.textContent).not.toContain('Reviewed instructions')
  expect(host.textContent).toContain('Space access revoked')
})

it('does not carry candidate drafts or pending replies into another server account', async () => {
  const f = fixture()
  await act(async () => root.render(<ProjectMemoryPanel request={f.request} scope={scope} projectId="project" snapshot={snapshot} onOpenTask={vi.fn()} />))
  await click('从产出创建候选')
  await act(async () => { const field = host.querySelector<HTMLTextAreaElement>('[aria-label="记忆候选内容"]')!; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, 'Alice private candidate'); field.dispatchEvent(new Event('input', { bubbles: true })) })
  await act(async () => root.render(<ProjectMemoryPanel request={f.request} scope={{ ...scope, userId: 'bob' }} projectId="project" snapshot={snapshot} onOpenTask={vi.fn()} />))
  expect(host.querySelector('[aria-label="创建项目记忆候选"]')).toBeNull()
  await click('从产出创建候选')
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="记忆候选内容"]')?.value).not.toBe('Alice private candidate')
})

it('blocks a multibyte candidate exceeding the server text byte limit before submitting', async () => {
  const f = fixture()
  await act(async () => root.render(<ProjectMemoryPanel request={f.request} scope={scope} projectId="project" snapshot={snapshot} onOpenTask={vi.fn()} />))
  await click('从产出创建候选')
  await act(async () => { const field = host.querySelector<HTMLTextAreaElement>('[aria-label="记忆候选内容"]')!; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '记'.repeat(5500)); field.dispatchEvent(new Event('input', { bubbles: true })) })
  expect(button('保存候选').disabled).toBe(true)
  await act(async () => host.querySelector('form[aria-label="创建项目记忆候选"]')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(f.request.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
})

it('retries the same durable candidate request after a lost response and remount', async () => {
  const f = fixture(); let lost = false
  const writes: string[] = []
  const request: RemoteRequest = async <T,>(path: string, init?: RequestInit) => {
    const result = await f.request<T>(path, init)
    if (path === '/lumo/api/projects/project/memories' && init?.method === 'POST') { writes.push(String(init.body)); if (!lost) { lost = true; throw new TypeError('response lost') } }
    return result
  }
  await act(async () => root.render(<ProjectMemoryPanel request={request} scope={scope} projectId="project" snapshot={snapshot} onOpenTask={vi.fn()} />))
  await click('从产出创建候选')
  await act(async () => host.querySelector('form[aria-label="创建项目记忆候选"]')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(button('核对候选提交')).toBeTruthy()
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="记忆候选内容"]')!.disabled).toBe(true)
  await act(async () => root.render(<div />))
  await act(async () => root.render(<ProjectMemoryPanel request={request} scope={scope} projectId="project" snapshot={snapshot} onOpenTask={vi.fn()} />))
  expect(button('核对候选提交')).toBeTruthy()
  await act(async () => host.querySelector('form[aria-label="创建项目记忆候选"]')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(writes).toHaveLength(2); expect(writes[0]).toBe(writes[1])
  expect(JSON.parse(writes[0]!).request_key).toBeTruthy()
  expect(button('核对候选提交')).toBeUndefined()
})
