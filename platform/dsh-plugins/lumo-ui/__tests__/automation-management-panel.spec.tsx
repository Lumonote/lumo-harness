// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AutomationManagementPanel } from '../src/client/automation-management-panel.tsx'
afterEach(cleanup)
const binding = { id: 'b', threadId: 'thread', version: 'revision', status: 'active', maxRepairAttempts: 3, remainingRepairs: 1, receiptCount: 2, pending: [{ event_id: 'lost', state: 'uncertain', summary: 'response lost', actions: ['reconcile'] }], state: { sessionRef: 's', memory: [{ id: 'm', label: 'Design', reference: { session_id: 's', from_seq: 0, to_seq: 1 } }], audit: [] } }
it('shows persistent recovery and requires an audit reason before reconciliation', async () => {
 const request = vi.fn(async (_path: string, init?: RequestInit) => init ? binding : ({ items: [binding] }))
 render(<AutomationManagementPanel request={request as never} />)
 const action = await screen.findByRole('button', { name: '核对持久回执' })
 expect((action as HTMLButtonElement).disabled).toBe(true)
 fireEvent.change(screen.getByLabelText('自动化操作原因'), { target: { value: '核对已完成任务' } }); fireEvent.click(action)
 await waitFor(() => expect(request).toHaveBeenCalledWith('/lumo/api/automation-bindings/b', expect.objectContaining({ method: 'POST', body: JSON.stringify({ action: 'reconcile', version: 'revision', reason: '核对已完成任务', eventId: 'lost' }) })))
})
it('revokes an exact memory identity and clears stale data on a failed refresh', async () => {
 const request = vi.fn(async (_path: string, init?: RequestInit) => init ? binding : ({ items: [binding] }))
 render(<AutomationManagementPanel request={request as never} />)
 await screen.findByRole('button', { name: '撤销来源 Design' }); fireEvent.change(screen.getByLabelText('自动化操作原因'), { target: { value: '撤回历史授权' } }); fireEvent.click(screen.getByRole('button', { name: '撤销来源 Design' }))
 await waitFor(() => expect(request.mock.calls.some(call => String(call[1]?.body).includes('memory-revoke'))).toBe(true))
 await waitFor(() => expect((screen.getByRole('button', { name: '刷新' }) as HTMLButtonElement).disabled).toBe(false))
 request.mockRejectedValueOnce(Error('access revoked')); fireEvent.click(screen.getByRole('button', { name: '刷新' }))
 await screen.findByRole('alert'); expect(screen.queryByRole('button', { name: '撤销来源 Design' })).toBeNull()
})
it('clears the previous audit reason and memory range before editing another binding', async () => {
 const other = { ...binding, id: 'next', state: { ...binding.state, sessionRef: 'next-session' } }
 const request = vi.fn(async () => ({ items: [binding, other] }))
 render(<AutomationManagementPanel request={request as never} />)
 const reason = await screen.findByLabelText<HTMLInputElement>('自动化操作原因')
 fireEvent.change(reason, { target: { value: '只对第一项有效' } })
 fireEvent.change(screen.getByLabelText('起始记录'), { target: { value: '8' } })
 fireEvent.change(screen.getByLabelText('结束记录'), { target: { value: '12' } })
 fireEvent.change(screen.getByLabelText('自动化绑定'), { target: { value: 'next' } })
 expect(reason.value).toBe('')
 expect(screen.getByLabelText<HTMLInputElement>('会话 ID').value).toBe('next-session')
 expect(screen.getByLabelText<HTMLInputElement>('起始记录').value).toBe('0')
 expect(screen.getByLabelText<HTMLInputElement>('结束记录').value).toBe('0')
 expect(screen.getByRole<HTMLButtonElement>('button', { name: '核对持久回执' }).disabled).toBe(true)
 expect(request).toHaveBeenCalledTimes(1)
})
