// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PersonalInboxPanel } from '../src/client/personal-inbox-panel.tsx'

// Flow inbox behavior has its own integration tests; keep task receipt races isolated here.
vi.mock('../src/client/flow-inbox-panel.tsx', () => ({ FlowInboxPanel: () => null }))
vi.mock('../src/client/automation-inbox-panel.tsx', () => ({ AutomationInboxPanel: () => null }))
const actor = { realm: 'realm', userId: 'alice' }
const entry = { id: 'task-1', title: '审阅合同', category: 'assigned', revision: 'rev-1', urgent: false, read: false, projectId: 'project-1' }
const page = { items: [entry], total: 51, unread: 51, next_cursor: 'next' }
beforeEach(() => { vi.stubGlobal('EventSource', undefined) })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('persists exact observed reads on the server, paginates, and opens the task', async () => {
 const request = vi.fn().mockResolvedValue(page); const open = vi.fn()
 render(<PersonalInboxPanel request={request} actor={actor} onOpen={open} />)
 await screen.findByText('审阅合同')
 expect(request).toHaveBeenCalledWith('/lumo/api/workforce/inbox?category=all&limit=50&cursor=')
 request.mockResolvedValueOnce({ ...entry, read: true })
 fireEvent.click(screen.getByRole('button', { name: '标为已读' }))
 await vi.waitFor(() => expect(request).toHaveBeenCalledWith('/lumo/api/workforce/inbox/task-1/read', { method: 'PUT', body: JSON.stringify({ revision: 'rev-1' }) }))
 await screen.findByText('50 项未读 · 51 项')
 fireEvent.click(screen.getByRole('button', { name: '打开任务' })); expect(open).toHaveBeenCalledWith('task-1')
 request.mockResolvedValueOnce({ items: [{ ...entry, id: 'task-2', title: '下一页任务' }], total: 51, unread: 50, next_cursor: '' })
 fireEvent.click(screen.getByRole('button', { name: '下一页待办' })); await screen.findByText('下一页任务')
 expect(request).toHaveBeenLastCalledWith('/lumo/api/workforce/inbox?category=all&limit=50&cursor=next')
})

it('reloads after a stale read and removes revoked tasks on refresh', async () => {
 const request = vi.fn().mockResolvedValueOnce(page).mockRejectedValueOnce(Object.assign(new Error('任务已更新'), { status: 409 })).mockResolvedValueOnce({ ...page, items: [{ ...entry, revision: 'rev-2' }] })
 render(<PersonalInboxPanel request={request} actor={actor} onOpen={vi.fn()} />)
 await screen.findByText('审阅合同'); fireEvent.click(screen.getByRole('button', { name: '标为已读' }))
 await screen.findByRole('alert')
 expect((screen.getByRole('button', { name: '标为已读' }) as HTMLButtonElement).disabled).toBe(false)
 request.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }))
 fireEvent.click(screen.getByRole('button', { name: '刷新待办' })); await screen.findByText('forbidden')
 expect(screen.queryByText('审阅合同')).toBeNull()
})

it('ignores earlier identity responses after the signed-in user changes', async () => {
 let resolve!: (value: unknown) => void
 const first = new Promise(finish => { resolve = finish })
 const request = vi.fn().mockReturnValueOnce(first).mockResolvedValue({ items: [], total: 0, unread: 0, next_cursor: '' })
 const view = render(<PersonalInboxPanel request={request} actor={actor} onOpen={vi.fn()} />)
 view.rerender(<PersonalInboxPanel request={request} actor={{ ...actor, userId: 'bob' }} onOpen={vi.fn()} />)
 await screen.findByText('0 项未读 · 0 项')
 await act(async () => { resolve(page) })
 expect(screen.queryByText('审阅合同')).toBeNull()
})

it('does not let an older refresh undo an acknowledged read of the same revision', async () => {
 let resolve!: (value: unknown) => void
 const oldRefresh = new Promise(finish => { resolve = finish })
 const request = vi.fn().mockResolvedValueOnce(page).mockReturnValueOnce(oldRefresh).mockResolvedValueOnce({ ...entry, read: true })
 render(<PersonalInboxPanel request={request} actor={actor} onOpen={vi.fn()} />)
 await screen.findByText('审阅合同')
 fireEvent.click(screen.getByRole('button', { name: '刷新待办' }))
 fireEvent.click(screen.getByRole('button', { name: '标为已读' }))
 await screen.findByText('50 项未读 · 51 项')
 await act(async () => { resolve(page) })
 expect(screen.getByText('50 项未读 · 51 项')).toBeDefined()
 expect((screen.getByRole('button', { name: '标为已读' }) as HTMLButtonElement).disabled).toBe(true)
})
