// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { TaskCollaboratorsPanel } from '../src/client/task-collaborators-panel.tsx'
import { ApiError } from '../src/client/api.ts'

afterEach(cleanup)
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
