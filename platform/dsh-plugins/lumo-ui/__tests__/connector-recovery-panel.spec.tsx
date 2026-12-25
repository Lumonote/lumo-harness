// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ConnectorRecoveryPanel } from '../src/client/connector-recovery-panel.tsx'
afterEach(cleanup)
const id = 'a'.repeat(40), base = '/lumo/api/connector-executions'
const receipt = { id, connectorId: 'orders', connectorVersion: 3, operation: 'create', state: 'unknown', investigations: [] }
it('records evidence and prepares separate compensation without replaying the unknown operation', async () => {
 const request = vi.fn().mockResolvedValueOnce({ items: [receipt], nextCursor: 'next:page' }).mockResolvedValueOnce(receipt).mockResolvedValueOnce({ ...receipt, resolution: 'inconclusive' }).mockResolvedValueOnce({ ...receipt, resolution: 'effect_confirmed', resourceId: 'order-7' })
 const compensate = vi.fn()
 render(<ConnectorRecoveryPanel request={request} scope="realm:alice" onCompensate={compensate} />)
 fireEvent.click(await screen.findByRole('button', { name: `核查 ${id}` }))
 fireEvent.click(await screen.findByRole('button', { name: '查询提供方执行结果' }))
 await screen.findByText('已查询提供方并追加核查记录。')
 expect(request).toHaveBeenNthCalledWith(3, `${base}/${id}/query`, { method: 'POST', body: '{}' })
 expect(screen.queryByRole('button', { name: '准备独立补偿请求' })).toBeNull()
 fireEvent.change(screen.getByLabelText('操作核查结论'), { target: { value: 'effect_confirmed' } })
 fireEvent.change(screen.getByLabelText('核查证据'), { target: { value: 'provider:audit-7' } })
 fireEvent.change(screen.getByLabelText('核查说明'), { target: { value: 'Provider confirms order exists' } })
 fireEvent.change(screen.getByLabelText('外部资源标识'), { target: { value: 'order-7' } })
 fireEvent.submit(screen.getByRole('button', { name: '保存操作核查' }).closest('form')!)
 fireEvent.click(await screen.findByRole('button', { name: '准备独立补偿请求' }))
 expect(JSON.parse(request.mock.calls[3]![1].body)).toEqual({ outcome: 'effect_confirmed', evidence: 'provider:audit-7', note: 'Provider confirms order exists', resourceId: 'order-7' })
 expect(compensate).toHaveBeenCalledWith(expect.objectContaining({ id, state: 'unknown' }))
 expect(request.mock.calls.every(([path]) => !path.includes('/invoke'))).toBe(true)
})
it('paginates within the current scope and clears receipts after authorization failure', async () => {
 const request = vi.fn().mockResolvedValueOnce({ items: [receipt], nextCursor: 'next:page' }).mockResolvedValueOnce({ items: [receipt] }).mockRejectedValueOnce(new Error('Access revoked'))
 render(<ConnectorRecoveryPanel request={request} scope="realm:alice" onCompensate={vi.fn()} />)
 fireEvent.click(await screen.findByRole('button', { name: '下一页待核查操作' }))
 await waitFor(() => expect(screen.queryByRole('button', { name: '下一页待核查操作' })).toBeNull())
 expect(request).toHaveBeenNthCalledWith(2, `${base}/unresolved?limit=25&cursor=next%3Apage`)
 fireEvent.click(screen.getByRole('button', { name: `核查 ${id}` }))
 await screen.findByText('Access revoked')
 expect(screen.queryByRole('button', { name: '查询提供方执行结果' })).toBeNull()
 expect(screen.queryByRole('button', { name: `核查 ${id}` })).toBeNull()
})
it.each([null, { ...receipt, id: 'b'.repeat(40) }, { ...receipt, state: 'succeeded' }])('rejects malformed or mismatched receipts', async invalid => {
 const request = vi.fn().mockResolvedValueOnce({ items: [receipt] }).mockResolvedValueOnce(invalid)
 render(<ConnectorRecoveryPanel request={request} scope="realm:alice" onCompensate={vi.fn()} />)
 fireEvent.click(await screen.findByRole('button', { name: `核查 ${id}` }))
 await screen.findByText('外部操作回执无效。')
 expect(screen.queryByRole('button', { name: '查询提供方执行结果' })).toBeNull()
})
it('discards late results when the signed identity changes', async () => {
 let finish!: (value: unknown) => void
 const request = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockResolvedValueOnce({ items: [] })
 const view = render(<ConnectorRecoveryPanel request={request} scope="realm:alice" onCompensate={vi.fn()} />)
 view.rerender(<ConnectorRecoveryPanel request={request} scope="realm:bob" onCompensate={vi.fn()} />)
 await act(async () => finish({ items: [receipt] }))
 expect(screen.queryByRole('button', { name: `核查 ${id}` })).toBeNull()
})
