// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { TrustedDeliveryPanel } from '../src/client/trusted-delivery-panel.tsx'
afterEach(cleanup)
it.each([undefined, { id: 'run', worker_id: 'user:other', state: 'RUNNING' }, { id: 'run', worker_id: 'user:worker', state: 'COMPLETED' }, { id: 'another', worker_id: 'user:worker', state: 'RUNNING' }])('does not offer human preparation for an unbound or closed execution', async run => {
 const request = vi.fn().mockRejectedValue(Object.assign(new Error('missing'), { status: 404 }))
 render(<TrustedDeliveryPanel request={request} actor={{ realm: 'realm', userId: 'worker' }} taskID="task" runID="run" run={run} />)
 await screen.findByText('由当前执行负责人在有效执行中准备交付契约。')
 expect(screen.queryByRole('button', { name: '开始人工交付' })).toBeNull()
})
const actor = { realm: 'realm', userId: 'reviewer' }, base = '/lumo/api/tasks/task/runs/run/trusted-delivery'
const delivery = { contract_digest: 'a'.repeat(64), manifest_digest: 'b'.repeat(64), contract: { realm: 'realm', task_id: 'task', run_id: 'run', kind: 'device', responsible_user_id: 'worker', reviewer_user_id: 'reviewer', capabilities: ['device:execution'], execution_context: { capabilities: ['device:execution'] }, session_ref: 's', node_id: 'n' }, manifest: { effects_state: 'unobserved', artifacts: [{ id: 'output', name: 'result.patch', sha256: 'c'.repeat(64) }] } }
const interrupted = { contract_digest: delivery.contract_digest, contract: delivery.contract, interruption_digest: 'f'.repeat(64), interruption: { contract_digest: delivery.contract_digest, execution_stopped: true, result: { state: 'FAILED', summary: 'Unknown provider outcome' }, effects: [] } }
const evidenceChoice = { task_id: 'audit-task', run_id: 'audit-run', artifact_id: 'audit-artifact', sha256: 'e'.repeat(64), name: 'audit.pdf', task_title: '独立审计' }
function deliveryRequest(...results: unknown[]) { return vi.fn(async (path: string) => path.includes('/evidence?') ? { items: [evidenceChoice], next_cursor: '' } : results.shift()) }
async function chooseEvidence() { await screen.findByRole('option', { name: '独立审计 · audit.pdf' }); fireEvent.change(screen.getByLabelText('独立证据 device:execution'), { target: { value: 'audit-artifact' } }) }
it('binds independent interruption evidence to its digest and never offers delivery approval', async () => {
 const observations = [{ capability: 'device:execution', disposition: 'no_effect', statement: 'No resource created', resource_refs: ['audit:absent'], evidence: [{ task_id: 'audit-task', run_id: 'audit-run', artifact_id: 'audit-artifact', sha256: 'e'.repeat(64) }] }]
 const request = deliveryRequest(interrupted, { ...interrupted, resolution_digest: 'd'.repeat(64), resolution: { observations } })
 render(<TrustedDeliveryPanel request={request} actor={actor} taskID="task" runID="run" />)
 await screen.findByText(/执行端已确认停止/)
 expect(screen.queryByRole('button', { name: '批准当前交付' })).toBeNull()
 fireEvent.change(screen.getByLabelText('核查结论 device:execution'), { target: { value: 'no_effect' } })
 for (const [label,value] of [['核查说明','No resource created'],['资源记录','audit:absent']]) fireEvent.change(screen.getByLabelText(label + ' device:execution'), { target: { value } })
 await chooseEvidence()
 fireEvent.submit(screen.getByRole('button', { name: '提交独立核查证据' }).closest('form')!)
 await screen.findByText('核查证据已绑定原始中断记录。')
 expect(request).toHaveBeenLastCalledWith(base + '/resolution', { method: 'POST', body: JSON.stringify({ contract_digest: delivery.contract_digest, interruption_digest: interrupted.interruption_digest, observations }) })
 expect(screen.queryByRole('button', { name: '批准当前交付' })).toBeNull()
})
it('keeps interruption without stop proof locked and prevents sealing a failed human run', async () => {
 const request = vi.fn().mockResolvedValue({ ...interrupted, contract: { ...delivery.contract, kind: 'human' }, interruption: { ...interrupted.interruption, execution_stopped: false } })
 render(<TrustedDeliveryPanel request={request} actor={{ ...actor,userId:'worker' }} taskID="task" runID="run" />)
 await screen.findByText('缺少执行停止证明，当前禁止重新尝试。')
 expect(screen.queryByRole('button', { name: '封存人工交付' })).toBeNull()
 expect(screen.queryByRole('button', { name: '提交独立核查证据' })).toBeNull()
})
it('requires independent evidence for every capability and binds approval to the exact resolution', async () => {
 const request = deliveryRequest(delivery, { ...delivery, resolution_digest: 'd'.repeat(64), resolution: { observations: [] } }, { ...delivery, resolution_digest: 'd'.repeat(64), review: { verdict: 'approve' } })
 render(<TrustedDeliveryPanel request={request} actor={actor} taskID="task" runID="run" />)
 await screen.findByText('result.patch · ' + 'c'.repeat(64))
 expect((screen.getByRole('button', { name: '批准当前交付' }) as HTMLButtonElement).disabled).toBe(true)
 for (const [label, value] of [['核查说明', 'Compared external resources with immutable audit'], ['资源记录', 'audit:receipt-1']]) fireEvent.change(screen.getByLabelText(label + ' device:execution'), { target: { value } })
 await chooseEvidence()
 fireEvent.submit(screen.getByRole('button', { name: '提交独立核查证据' }).closest('form')!)
 await screen.findByText('核查证据已绑定本次交付，仍需独立审核。')
 expect(request).toHaveBeenNthCalledWith(3, base + '/resolution', { method: 'POST', body: JSON.stringify({ contract_digest: delivery.contract_digest, manifest_digest: delivery.manifest_digest, observations: [{ capability: 'device:execution', disposition: 'reconciled', statement: 'Compared external resources with immutable audit', resource_refs: ['audit:receipt-1'], evidence: [{ task_id: 'audit-task', run_id: 'audit-run', artifact_id: 'audit-artifact', sha256: 'e'.repeat(64) }] }] }) })
 fireEvent.click(screen.getByRole('button', { name: '批准当前交付' }))
 await screen.findByText('当前交付版本审核通过。')
 expect(request).toHaveBeenLastCalledWith(base + '/review', { method: 'POST', body: JSON.stringify({ contract_digest: delivery.contract_digest, manifest_digest: delivery.manifest_digest, resolution_digest: 'd'.repeat(64), verdict: 'approve' }) })
})
it('does not offer producer self-review and clears stale identity responses', async () => {
 const request = vi.fn().mockResolvedValueOnce(delivery)
 const view = render(<TrustedDeliveryPanel request={request} actor={{ ...actor, userId: 'worker' }} taskID="task" runID="run" />)
 await screen.findByText('result.patch · ' + 'c'.repeat(64))
 expect(screen.queryByRole('button', { name: '批准当前交付' })).toBeNull()
 let resolve!: (value: unknown) => void
 request.mockReturnValueOnce(new Promise(finish => { resolve = finish })).mockRejectedValue(new Error('revoked'))
 fireEvent.click(screen.getByRole('button', { name: '刷新交付契约' }))
 view.rerender(<TrustedDeliveryPanel request={request} actor={{ ...actor, userId: 'another' }} taskID="task" runID="run" />)
 await screen.findByText('revoked')
 await act(async () => resolve(delivery))
 expect(screen.queryByText('result.patch · ' + 'c'.repeat(64))).toBeNull()
})
it('freezes human work before accepting an immutable textual delivery', async () => {
 const human = { contract_digest: delivery.contract_digest, contract: { ...delivery.contract, kind: 'human', capabilities: ['deliverable:files'] } }
 const request = vi.fn().mockRejectedValueOnce(Object.assign(new Error('missing'), { status: 404 })).mockResolvedValueOnce(human).mockResolvedValueOnce({ ...human, manifest_digest: delivery.manifest_digest, manifest: { effects_state: 'observed', artifacts: [] } })
 render(<TrustedDeliveryPanel request={request} actor={{ ...actor, userId: 'worker' }} taskID="task" runID="run" run={{ id: 'run', worker_id: 'user:worker', state: 'ASSIGNED', assigned_node_id: 'n', session_ref: 'assigned-session' }} />)
 fireEvent.click(await screen.findByRole('button', { name: '开始人工交付' }))
 await screen.findByText('目标与权限已冻结，可以开始人工执行。')
 expect(request).toHaveBeenNthCalledWith(2, base + '/prepare', { method: 'PUT', body: '{"kind":"human","session_ref":"assigned-session","node_id":"n"}' })
 fireEvent.change(screen.getByLabelText('交付摘要'), { target: { value: 'Ready' } }); fireEvent.change(screen.getByLabelText('交付正文'), { target: { value: 'Immutable report' } })
 fireEvent.submit(screen.getByRole('button', { name: '封存人工交付' }).closest('form')!)
 await screen.findByText('交付已封存，等待独立审核。')
 const body = JSON.parse(request.mock.calls[2]![1].body)
 expect(body.result).toMatchObject({ task_id: 'task', run_id: 'run', state: 'COMPLETED', session_ref: 's', node_id: 'n', files: [{ name: 'delivery.md', text: 'Immutable report' }] })
 expect(body).not.toHaveProperty('effects_complete')
})
it('refuses resolution when evidence has disappeared from the current authorized catalog', async () => {
 let available = true
 const request = vi.fn(async (path: string) => path.includes('/evidence?') ? { items: available ? [evidenceChoice] : [], next_cursor: '' } : delivery)
 render(<TrustedDeliveryPanel request={request as never} actor={actor} taskID="task" runID="run" />)
 await chooseEvidence()
 available = false
 fireEvent.click(screen.getByRole('button', { name: '刷新证据目录' }))
 await screen.findByText('暂无可用独立证据。请先在独立审计任务中提交产物，再刷新目录。')
 expect((screen.getByRole('button', { name: '提交独立核查证据' }) as HTMLButtonElement).disabled).toBe(true)
 fireEvent.submit(screen.getByRole('button', { name: '提交独立核查证据' }).closest('form')!)
 expect(request.mock.calls.some(([path]) => path.endsWith('/resolution'))).toBe(false)
})
it('ignores a late evidence catalog when the reviewer identity changes', async () => {
 let resolve!: (value: unknown) => void
 const request = vi.fn(async (path: string) => path.includes('/evidence?') ? new Promise(finish => { resolve = finish }) : delivery)
 const view = render(<TrustedDeliveryPanel request={request as never} actor={actor} taskID="task" runID="run" />)
 await vi.waitFor(() => expect(resolve).toBeTypeOf('function'))
 view.rerender(<TrustedDeliveryPanel request={request as never} actor={{ ...actor, userId: 'other' }} taskID="task" runID="run" />)
 await act(async () => resolve({ items: [evidenceChoice], next_cursor: '' }))
 expect(screen.queryByRole('option', { name: '独立审计 · audit.pdf' })).toBeNull()
 expect(screen.queryByRole('button', { name: '提交独立核查证据' })).toBeNull()
})
