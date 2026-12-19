// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ModelOperationsPanel } from '../src/client/model-operations-panel.tsx'
afterEach(cleanup)
const actor = { realm: 'realm', userId: 'admin' }, base = '/lumo/api/model-operations'
const deployment = { id: 'primary', logicalModel: 'chat', actualModel: 'model-v1', upstreamBaseUrl: 'https://provider.example/v1', apiKeySet: true, priceInPerMtok: 1, priceOutPerMtok: 2, tenantAllowlist: ['realm'], capabilities: ['chat'], enabled: true, healthy: true, approvedFallback: false, priority: 0, failures: 0, circuitUntil: null }
const intent = { id: 'intent-1', logicalModel: 'chat', actualModel: 'model-v1', deploymentId: 'primary', phase: 'pending', usageState: 'unknown', upstreamRequestId: 'provider-1', strict: true, reservedTokens: 100, reservedCents: 4, rateIn: 1, rateOut: null, context: { userId: 'worker', projectId: 'project', componentId: 'run', sessionRef: 'session' }, createdAt: '2026-12-03' }
function fixture() {
 return vi.fn(async (path: string, init?: RequestInit) => init ? path.endsWith('/reconcile') ? { settled: true } : null : path.endsWith('/deployments') ? [deployment] : [intent])
}
it('preserves an existing secret when editing routing and requires explicit secret clearing', async () => {
 const request = fixture()
 render(<ModelOperationsPanel request={request} actor={actor} platformAdmin />)
 fireEvent.click(await screen.findByRole('button', { name: '编辑 primary' }))
 expect((screen.getByLabelText('替换密钥') as HTMLInputElement).value).toBe('')
 fireEvent.change(screen.getByLabelText('实际模型'), { target: { value: 'model-v2' } })
 fireEvent.submit(screen.getByRole('button', { name: '保存模型部署' }).closest('form')!)
 await screen.findByText('模型部署已保存。')
 const write = request.mock.calls.find(([, init]) => init?.method === 'PUT')!
 expect(write[0]).toBe(base + '/deployments/primary')
 expect(JSON.parse(String(write[1]?.body))).toMatchObject({ actualModel: 'model-v2', tenantAllowlist: ['realm'], enabled: true, approvedFallback: false })
 expect(JSON.parse(String(write[1]?.body))).not.toHaveProperty('apiKey')
 fireEvent.click(await screen.findByRole('button', { name: '编辑 primary' }))
 fireEvent.click(screen.getByLabelText('清除现有密钥'))
 fireEvent.submit(screen.getByRole('button', { name: '保存模型部署' }).closest('form')!)
 await waitFor(() => expect(request.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(2))
 const writes = request.mock.calls.filter(([, init]) => init?.method === 'PUT')
 expect(JSON.parse(String(writes[1]![1]?.body)).apiKey).toBe('')
})
it('requires actual counters and evidence instead of copying the reservation as actual usage', async () => {
 const request = fixture()
 render(<ModelOperationsPanel request={request} actor={actor} platformAdmin />)
 fireEvent.click(await screen.findByRole('button', { name: '核对 intent-1' }))
 expect((screen.getByLabelText('已确认输入 tokens') as HTMLInputElement).value).toBe('')
 fireEvent.change(screen.getByLabelText('已确认输入 tokens'), { target: { value: '11' } })
 fireEvent.change(screen.getByLabelText('已确认输出 tokens'), { target: { value: '0' } })
 fireEvent.change(screen.getByLabelText('缺失输出费率（美元/百万 token）'), { target: { value: '2' } })
 fireEvent.change(screen.getByLabelText('提供方证据及核对说明'), { target: { value: 'Provider invoice line 42' } })
 fireEvent.submit(screen.getByRole('button', { name: '确认用量并结算' }).closest('form')!)
 await screen.findByText('用量已核对并入账。')
 const write = request.mock.calls.find(([, init]) => init?.method === 'POST')!
 expect(write[0]).toBe(base + '/metering/intent-1/reconcile')
 expect(JSON.parse(String(write[1]?.body))).toEqual({ usage: { state: 'known', inputTokens: 11, outputTokens: 0, upstreamRequestId: 'provider-1', actualModel: 'model-v1', rateOut: 2 }, evidence: 'Provider invoice line 42' })
})
it('drops late private responses after the administrator identity is revoked', async () => {
 let finish!: (value: unknown) => void
 const request = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve })).mockResolvedValue([intent])
 const view = render(<ModelOperationsPanel request={request} actor={actor} platformAdmin />)
 view.rerender(<ModelOperationsPanel request={request} actor={{ ...actor, userId: 'viewer' }} platformAdmin={false} />)
 await act(async () => finish([deployment]))
 expect(screen.queryByRole('button', { name: '编辑 primary' })).toBeNull()
 expect(request).toHaveBeenCalledTimes(2)
})

it('compares actual deployments using local rate estimates and hides private results on role change',async()=>{
 const request = vi.fn(async (path:string)=>path.endsWith('/deployments') ? [
   {...deployment,outcomeSuccesses:3,outcomeFailures:1,latencyMs:17},
   {...deployment,id:'image',actualModel:'model-image',capabilities:['vision'],priceInPerMtok:2},
 ] : [])
 const view=render(<ModelOperationsPanel request={request} actor={actor} platformAdmin />)
 fireEvent.click(await screen.findByText('对比模型费用、速度与成功率'))
 const table = screen.getByRole('table')
 expect(table.textContent).toContain('75.0%')
 expect(table.textContent).toContain('暂无样本')
 expect(table.textContent).toContain('$0.002000')
 fireEvent.change(screen.getByLabelText('需要能力'),{target:{value:'vision'}})
 fireEvent.change(screen.getByLabelText('输入 tokens'),{target:{value:'2000'}})
 expect(table.textContent).not.toContain('model-v1')
 expect(table.textContent).toContain('$0.005000')
 expect(request).toHaveBeenCalledTimes(2)
 view.rerender(<ModelOperationsPanel request={request} actor={{...actor,userId:'viewer'}} platformAdmin={false} />)
 expect(screen.queryByText('对比模型费用、速度与成功率')).toBeNull()
})
