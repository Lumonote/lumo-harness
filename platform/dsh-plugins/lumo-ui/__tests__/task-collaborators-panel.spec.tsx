// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { TaskCollaboratorsPanel } from '../src/client/task-collaborators-panel.tsx'
import { ApiError } from '../src/client/api.ts'

afterEach(cleanup)
const privateSnapshot = {
  collaborators: [{ subject_type: 'user', subject_id: 'private-reader', access: 'viewer', reason: 'private-reason' }],
  revision: 3, can_manage: true, actions: { review: true, publish: true },
  authority_sources: [{ task_id: 'private-parent', subject_type: 'user', subject_id: 'private-reader', access: 'viewer', actions: ['review'], source: 'temporary', inherited: true }],
}

it.each([401, 403])('clears authority, sources, directory and edits when a refresh returns %s', async status => {
  let denied = false
  const request = vi.fn(async (path: string) => {
    if (path.endsWith('/collaborators')) { if (denied) throw new ApiError(status, {}, 'Access denied'); return privateSnapshot }
    if (path.endsWith('/users')) return { users: [{ id: 'private-reader', display_name: 'Private reader' }] }
    return { departments: [] }
  }) as unknown as <T>(path: string, init?: RequestInit) => Promise<T>
  render(<TaskCollaboratorsPanel request={request} taskID="task" />)
  fireEvent.click(await screen.findByRole('button', { name: '修改期限与责任' }))
  expect(screen.getByText(/当前可执行：验收任务/)).toBeDefined()
  denied = true
  fireEvent.click(screen.getByRole('button', { name: '刷新' }))
  await screen.findByRole('alert')
  expect(screen.queryByText(/当前可执行/)).toBeNull()
  expect(screen.queryByText(/private-parent/)).toBeNull()
  expect(screen.queryByText('Private reader')).toBeNull()
  expect(screen.queryByLabelText('委派原因')).toBeNull()
  expect(screen.queryByText('未保存的修改草稿')).toBeNull()
})

it.each([401, 403])('clears authority and the attempted draft when a save returns %s', async status => {
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PUT') throw new ApiError(status, {}, 'Access denied')
    if (path.endsWith('/collaborators')) return privateSnapshot
    if (path.endsWith('/users')) return { users: [{ id: 'private-reader', display_name: 'Private reader' }] }
    return { departments: [] }
  }) as unknown as <T>(path: string, init?: RequestInit) => Promise<T>
  render(<TaskCollaboratorsPanel request={request} taskID="task" />)
  fireEvent.click(await screen.findByRole('button', { name: '移除' }))
  await screen.findByRole('alert')
  expect(screen.queryByText(/当前可执行/)).toBeNull()
  expect(screen.queryByText(/private-parent/)).toBeNull()
  expect(screen.queryByText('Private reader')).toBeNull()
  expect(screen.queryByLabelText('添加用户或部门')).toBeNull()
  expect(screen.queryByText('未保存的修改草稿')).toBeNull()
})

it('clears the old identity immediately while its replacement request is pending', async () => {
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PUT') throw new ApiError(409, {}, 'Conflict')
    if (path.endsWith('/collaborators')) return privateSnapshot
    if (path.endsWith('/users')) return { users: [{ id: 'private-reader', display_name: 'Private reader' }] }
    return { departments: [] }
  }) as unknown as <T>(path: string, init?: RequestInit) => Promise<T>
  const { rerender } = render(<TaskCollaboratorsPanel request={request} taskID="task" />)
  fireEvent.click(await screen.findByRole('button', { name: '移除' }))
  await screen.findByText('未保存的修改草稿')
  let finish!: (value: unknown) => void
  const replacement = vi.fn(() => new Promise(resolve => { finish = resolve })) as unknown as typeof request
  rerender(<TaskCollaboratorsPanel request={replacement} taskID="task" />)
  expect(screen.queryByText(/private-parent/)).toBeNull()
  expect(screen.queryByText('Private reader')).toBeNull()
  expect(screen.queryByText('未保存的修改草稿')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  await act(async () => finish({ collaborators: [], revision: 0, can_manage: false }))
  expect(screen.queryByText(/private-parent/)).toBeNull()
})

it('renews an expired grant, rejects a past renewal, and refreshes authority after saving', async () => {
  const writes: unknown[] = []
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PUT') { const body = JSON.parse(String(init.body)); writes.push(body); return { collaborators: body.collaborators, revision: 4, can_manage: true, authority_sources: [{ task_id: 'task', subject_type: 'role', subject_id: 'realm_admin', access: 'contributor', actions: ['review'], source: 'realm-administrator', inherited: false }] } }
    if (path.endsWith('/collaborators')) return { collaborators: [{ subject_type: 'user', subject_id: 'alice:ops', access: 'viewer', expires_at: '2000-01-01T00:00:00Z', actions: ['publish'], reason: '历史替班', source: 'task-owner' }], revision: 3, can_manage: true }
    if (path.endsWith('/users')) return { users: [{ id: 'alice:ops', display_name: 'Alice' }] }
    return { departments: [] }
  }) as unknown as <T>(path: string, init?: RequestInit) => Promise<T>
  render(<TaskCollaboratorsPanel request={request} taskID="task" />)
  fireEvent.click(await screen.findByRole('button', { name: '修改期限与责任' }))
  expect(screen.getByLabelText('Alice 权限').hasAttribute('disabled')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '保存授权修改' }))
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', '授权到期时间必须晚于当前时间。')
  expect(writes).toHaveLength(0)
  fireEvent.change(screen.getByLabelText('授权到期时间'), { target: { value: '2099-12-01T10:00' } })
  fireEvent.change(screen.getByLabelText('委派原因'), { target: { value: '延长替班' } })
  fireEvent.click(screen.getByRole('button', { name: '保存授权修改' }))
  expect(await screen.findByText(/角色 realm_admin/)).toBeDefined()
  expect(writes).toEqual([{ expected_revision: 3, collaborators: [{ subject_type: 'user', subject_id: 'alice:ops', access: 'viewer', expires_at: new Date('2099-12-01T10:00').toISOString(), source: 'task-owner', reason: '延长替班', actions: ['publish'] }] }])
})

it('does not show a late response from another task', async () => {
  let finishOld!: (value: unknown) => void
  const request = vi.fn(async (path: string) => {
    if (path.includes('/old/')) return new Promise(resolve => { finishOld = resolve })
    return { collaborators: [{ subject_type: 'user', subject_id: 'new-reader', access: 'viewer' }], revision: 1, can_manage: false }
  }) as unknown as <T>(path: string, init?: RequestInit) => Promise<T>
  const { rerender } = render(<TaskCollaboratorsPanel request={request} taskID="old" />)
  rerender(<TaskCollaboratorsPanel request={request} taskID="new" />)
  await screen.findByText('new-reader')
  finishOld({ collaborators: [{ subject_type: 'user', subject_id: 'old-secret', access: 'viewer' }], revision: 0, can_manage: true })
  await waitFor(() => expect(screen.queryByText('old-secret')).toBeNull())
})

it('submits an expiring explicit publisher grant with provenance and explains inherited authority', async () => {
  const writes: unknown[] = []
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PUT') { const body = JSON.parse(String(init.body)); writes.push(body); return { collaborators: body.collaborators, revision: 2, can_manage: true } }
    if (path.endsWith('/collaborators')) return { collaborators: [], revision: 1, can_manage: true, authority_sources: [{ task_id: 'parent-task', subject_type: 'department', subject_id: 'research', access: 'viewer', actions: ['publish'], source: 'temporary-review', reason: '替班审核', inherited: true }] }
    if (path.endsWith('/users')) return { users: [{ id: 'alice', display_name: 'Alice' }] }
    return { departments: [] }
  }) as unknown as <T>(path: string, init?: RequestInit) => Promise<T>
  render(<TaskCollaboratorsPanel request={request} taskID="task" />)
  await screen.findByText(/继承自 parent-task/)
  fireEvent.change(screen.getByLabelText('添加用户或部门'), { target: { value: 'user:alice' } })
  fireEvent.change(screen.getByLabelText('授权到期时间'), { target: { value: '2099-12-01T10:00' } })
  fireEvent.change(screen.getByLabelText('授权来源'), { target: { value: 'temporary-review' } })
  fireEvent.change(screen.getByLabelText('委派原因'), { target: { value: '替班审核' } })
  fireEvent.click(screen.getByLabelText('发布或撤回记忆'))
  fireEvent.click(screen.getByRole('button', { name: '添加' }))
  await screen.findByRole('status')
  expect(writes).toEqual([{ expected_revision: 1, collaborators: [{ subject_type: 'user', subject_id: 'alice', access: 'viewer', expires_at: new Date('2099-12-01T10:00').toISOString(), source: 'temporary-review', reason: '替班审核', actions: ['publish'] }] }])
})
it('keeps the failed removal draft on 409 and reloads the new revision before editing again', async () => {
  let revision = 0
  const grant = { subject_type: 'user', subject_id: 'alice', access: 'viewer' }
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body))
      if (body.expected_revision === 0) { revision = 1; throw new ApiError(409, {}, 'Conflict') }
      expect(body.expected_revision).toBe(1)
      return { collaborators: [], revision: 2, can_manage: true }
    }
    if (path.endsWith('/collaborators')) return { collaborators: [grant], revision, can_manage: true }
    if (path.endsWith('/users')) return { users: [{ id: 'alice', display_name: 'Alice' }] }
    return { departments: [] }
  }) as unknown as <T>(path: string, init?: RequestInit) => Promise<T>
  render(<TaskCollaboratorsPanel request={request} taskID="task" />)
  fireEvent.click(await screen.findByRole('button', { name: '移除' }))
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('修改草稿已保留'))
  expect(screen.getByRole('button', { name: '移除' }).hasAttribute('disabled')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '刷新' }))
  await waitFor(() => expect(screen.getByRole('button', { name: '移除' }).hasAttribute('disabled')).toBe(false))
  expect(screen.getByText('移除全部显式协作者。')).toBeDefined()
  fireEvent.click(screen.getByRole('button', { name: '移除' }))
  expect(await screen.findByRole('status')).toHaveProperty('textContent', '任务协作者已更新。')
  expect(screen.queryByText('未保存的修改草稿')).toBeNull()
})
