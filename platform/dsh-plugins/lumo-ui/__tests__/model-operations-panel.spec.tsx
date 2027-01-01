// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ModelOperationsPanel, type Deployment } from '../src/client/model-operations-panel.tsx'
import { compareModels } from '../src/client/model-comparison.tsx'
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
it('rejects blank evidence and counters that would be rounded before reconciliation', async () => {
 const request = fixture()
 render(<ModelOperationsPanel request={request} actor={actor} platformAdmin />)
 fireEvent.click(await screen.findByRole('button', { name: '核对 intent-1' }))
 const submit = () => fireEvent.submit(screen.getByRole('button', { name: '确认用量并结算' }).closest('form')!)
 fireEvent.change(screen.getByLabelText('已确认输入 tokens'), { target: { value: '0' } })
 fireEvent.change(screen.getByLabelText('已确认输出 tokens'), { target: { value: '12' } })
 fireEvent.change(screen.getByLabelText('缺失输出费率（美元/百万 token）'), { target: { value: '2' } })
 fireEvent.change(screen.getByLabelText('提供方证据及核对说明'), { target: { value: '    ' } })
 submit()
 expect(screen.getByRole('alert').textContent).toContain('有效证据')
 fireEvent.change(screen.getByLabelText('提供方证据及核对说明'), { target: { value: 'Invoice' } })
 fireEvent.change(screen.getByLabelText('已确认输入 tokens'), { target: { value: '9007199254740993' } })
 submit()
 expect(request).toHaveBeenCalledTimes(2)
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

const managed: Deployment = { ...deployment, routingPolicy: 'balanced', providerEnabled: true }
function management(rows: Deployment[]) {
 const request = vi.fn(async (path: string, init?: RequestInit) => init ? null : path.endsWith('/deployments') ? rows : [])
 render(<ModelOperationsPanel request={request} actor={actor} platformAdmin />)
 return {
  request,
  writes: () => request.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, init]) => JSON.parse(String(init?.body))),
  save: () => fireEvent.submit(screen.getByRole('button', { name: '保存模型部署' }).closest('form')!),
 }
}

it.each(['priority', 'balanced', 'quality', 'price', 'latency'])('updates the logical routing policy to %s only after an explicit change', async policy => {
 const initial = policy === 'balanced' ? 'quality' : 'balanced'
 const { save, writes } = management([{ ...managed, routingPolicy: initial }])
 fireEvent.click(await screen.findByRole('button', { name: '编辑 primary' }))
 const selector = screen.getByLabelText<HTMLSelectElement>('逻辑模型路由策略')
 expect(selector.value).toBe(initial)
 fireEvent.change(selector, { target: { value: policy } })
 expect(screen.getByText(/保存后将对「chat」的所有部署/)).toBeTruthy()
 if (policy === 'quality') expect(screen.getByText(/无法评判回答内容/)).toBeTruthy()
 if (policy === 'balanced') expect(screen.getByText(/50%、25%、25%/)).toBeTruthy()
 save()
 await screen.findByText('模型部署已保存。')
 expect(writes()[0]).toMatchObject({ routingPolicy: policy })
 expect(writes()[0]).not.toHaveProperty('providerEnabled')
})

it('does not overwrite a shared policy when adding to an existing model or switching the logical model', async () => {
 const { save, writes } = management([managed, { ...managed, id: 'image', logicalModel: 'vision', routingPolicy: 'price' }])
 await screen.findByRole('button', { name: '编辑 primary' })
 fireEvent.click(screen.getByRole('button', { name: '新增模型部署' }))
 const selector = screen.getByLabelText<HTMLSelectElement>('逻辑模型路由策略')
 fireEvent.change(screen.getByLabelText('部署标识'), { target: { value: 'candidate' } })
 fireEvent.change(screen.getByLabelText('逻辑模型'), { target: { value: 'vision' } })
 expect(selector.value).toBe('price')
 fireEvent.change(selector, { target: { value: 'quality' } })
 fireEvent.change(screen.getByLabelText('逻辑模型'), { target: { value: 'chat' } })
 expect(selector.value).toBe('balanced')
 fireEvent.change(screen.getByLabelText('实际模型'), { target: { value: 'model-v2' } })
 fireEvent.change(screen.getByLabelText('提供方地址'), { target: { value: 'https://up.example' } })
 save()
 await screen.findByText('模型部署已保存。')
 expect(writes()[0]).toMatchObject({ logicalModel: 'chat' })
 expect(writes()[0]).not.toHaveProperty('routingPolicy')
})

it('blocks duplicate deployment IDs and requires a fresh credential decision for a new target', async () => {
 const { save, writes } = management([{ ...managed, id: 'new' }])
 fireEvent.click(await screen.findByRole('button', { name: '编辑 new' }))
 fireEvent.change(screen.getByLabelText('提供方地址'), { target: { value: 'https://other.example' } })
 save()
 expect(screen.getByRole('alert').textContent).toContain('提供方地址已改变')
 fireEvent.change(screen.getByLabelText('替换密钥'), { target: { value: 'private-fixture' } })
 fireEvent.click(screen.getByLabelText('清除现有密钥'))
 save()
 expect(screen.getByRole('alert').textContent).toContain('只能选择一项')
 fireEvent.click(screen.getByRole('button', { name: '新增模型部署' }))
 expect(screen.getByLabelText<HTMLInputElement>('替换密钥').value).toBe('')
 fireEvent.change(screen.getByLabelText('部署标识'), { target: { value: 'new' } })
 save()
 expect(screen.getByRole('alert').textContent).toContain('部署标识已存在')
 expect(writes()).toHaveLength(0)
})

it('keeps blocked deployments visible for diagnostics and never promotes a new primary after filtering', async () => {
 const extra = { ...managed, priority: 1, capabilities: ['chat', 'tools'], approvedFallback: true }
 const { request } = management([
  { ...managed, enabled: false }, { ...extra, id: 'unapproved', approvedFallback: false },
  { ...extra, id: 'disabled', providerEnabled: false }, { ...extra, id: 'other', tenantAllowlist: ['different'] },
  { ...extra, id: 'cooling', circuitUntil: '2999-01-01T00:00:00Z' },
  { ...extra, id: 'candidate' }, { ...managed, id: 'image', logicalModel: 'vision' },
 ])
 fireEvent.click(await screen.findByText('对比模型费用、速度与成功率'))
 const table = screen.getByRole('table')
 fireEvent.change(screen.getByLabelText('筛选逻辑模型'), { target: { value: 'chat' } })
 fireEvent.change(screen.getByLabelText('试算租户'), { target: { value: 'realm' } })
 fireEvent.change(screen.getByLabelText('需要能力'), { target: { value: 'tools' } })
 for (const reason of ['未获候补批准', '该租户未获授权', '提供方停用', '熔断中']) expect(table.textContent).toContain(reason)
 expect(table.textContent).not.toContain('primary')
 fireEvent.click(screen.getByRole('checkbox', { name: /只看符合配置的部署（1 \/ 5）/ }))
 expect(table.querySelectorAll('tbody tr')).toHaveLength(1)
 expect(table.textContent).toContain('candidate')
 fireEvent.change(screen.getByLabelText('试算租户'), { target: { value: 'no-access' } })
 expect(screen.getByText(/没有符合当前条件的部署/)).toBeTruthy()
 expect(request).toHaveBeenCalledTimes(2)
})

it('never treats missing rates, invalid latency or overflowing samples as a free, fast or reliable deployment', () => {
 const bad = { ...managed, id: 'bad', priceInPerMtok: NaN, latencyMs: -1, outcomeSuccesses: Number.MAX_SAFE_INTEGER, outcomeFailures: 1 }
 const zero = { ...managed, id: 'zero', priceInPerMtok: 0, priceOutPerMtok: 0, latencyMs: 0, outcomeSuccesses: 0, outcomeFailures: 2 }
 for (const sort of ['cost', 'latency', 'reliability'] as const) {
  const rows = compareModels([bad, zero], 1, 1, sort, '')
  expect(rows[0]).toMatchObject({ cost: 0, latency: 0, reliability: 0, samples: 2 })
  expect(rows[1]).toMatchObject({ cost: undefined, latency: undefined, reliability: undefined, samples: 0 })
 }
})

it('distinguishes small positive fees from zero and missing history from a measured failure', async () => {
 management([{ ...managed, priceInPerMtok: 0.000001, priceOutPerMtok: 0, outcomeSuccesses: 0, outcomeFailures: 10 }])
 fireEvent.click(await screen.findByText('对比模型费用、速度与成功率'))
 const table = screen.getByRole('table')
 expect(table.textContent).toContain('<$0.000001')
 expect(table.textContent).toContain('成功 0 / 10 次')
 fireEvent.change(screen.getByLabelText('输入 tokens'), { target: { value: '' } })
 expect(screen.getByRole('alert').textContent).toContain('请输入')
 expect(table.textContent).not.toContain('$')
})
