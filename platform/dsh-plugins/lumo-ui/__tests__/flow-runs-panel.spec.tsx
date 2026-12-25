// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FlowRunsPanel, flowVersionChanges } from '../src/client/flow-runs-panel.tsx'

it('compares execution configuration, nested definitions, conditions and parallelism', () => {
 const before = { parallelism: 1, nodes: [{ id: 'send', operator: 'connector.invoke', config: { operation: 'draft' }, retry: { maxAttempts: 1 }, subflow: { nodes: [], edges: [] } }], edges: [{ from: 'send', to: 'next', when: true }] }
 const after = { parallelism: 2, nodes: [{ id: 'send', operator: 'connector.invoke', config: { operation: 'publish' }, retry: { maxAttempts: 2 }, subflow: { nodes: [{ id: 'child', operator: 'identity' }], edges: [] } }], edges: [{ from: 'send', to: 'next', when: false }] }
 const changes = flowVersionChanges(before, after).join('\n')
 expect(changes).toContain('节点配置变更：send')
 expect(changes).toContain('连线配置变更：send→next')
 expect(changes).toContain('流程配置变更：parallelism')
 expect(flowVersionChanges(before, JSON.parse(JSON.stringify(before)))).toEqual(['两个发布快照的流程定义一致。'])
})

let container: HTMLDivElement
const flows = [{ id: 'a', name: '流程A' }, { id: 'b', name: '流程B' }]
const runs = [{ id: 42, automation_id: 'manual', status: 'failed', flow_version: 2, started_at: '' }]
async function mount(request: typeof import('../src/client/api.ts').api) {
  container = render(<FlowRunsPanel flows={flows} request={request} />).container
}
async function choose(value: string) {
  await act(async () => {
    const select = container.querySelector('select')!; select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  if (value === 'a') await waitFor(() => expect(read()).toBeDefined())
}
const read = () => [...container.querySelectorAll('button')].find(button => button.textContent === '查看结果 #42')!
afterEach(cleanup)

describe('manual Flow receipt UI', () => {
  it('offers explicit approval renewal only for the server-confirmed expired attempt', async () => {
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') return { status: 'ready' }
      if (path.endsWith('/runs')) return { runs: [{ ...runs[0],status:'waiting' }] }
      if (path.endsWith('/result')) return { id:42,status:'waiting',generation:2,nodes:[{nodeId:'write',attempt:2,operator:'connector.invoke',status:'waiting',renewableApproval:true,recoveryReason:'approval_expired'},{nodeId:'compensate',attempt:1,operator:'connector.compensate',status:'waiting',recoveryReason:'compensation_investigation_required',executionRef:'receipt-original'}] }
      if (path.endsWith('/waiting')) return {runId:42,nodes:[]}
      return {operators:[]}
    })
    await mount(request as never); await choose('a'); await act(async()=>read().click())
    const renewal=[...container.querySelectorAll('button')].find(button=>button.textContent==='重新申请审批 write')!
    expect(renewal).toBeDefined()
    expect(container.textContent).toContain('请在原操作入口完成外部效果核查，再继续补偿。')
    expect(container.textContent).toContain('receipt-original')
    await act(async()=>renewal.click())
    expect(request.mock.calls.filter(([,init])=>init?.method==='POST')).toEqual([['/lumo/api/flows/a/runs/42/nodes/write/renew-approval',{method:'POST',body:'{"attempt":2}'}]])
  })
  it('keeps independent decisions separate from resume and shows automatic receipts', async () => {
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') return { status: 'recorded' }
      if (path.endsWith('/runs')) return { runs: [{ ...runs[0], automation_id: 'cron-1', status: 'waiting' }] }
      if (path.endsWith('/result')) throw new Error('Only original executor can read all results')
      if (path.endsWith('/waiting')) return { runId: 42, status: 'waiting', nodes: [{ nodeId: 'approve', attempt: 2, operator: 'human.approval', title: 'Review draft', input: { summary: 'safe subset' }, canDecide: true }] }
      return { operators: [] }
    })
    await mount(request as never); await choose('a'); await act(async () => read().click())
    const approval = [...container.querySelectorAll('button')].find(button => button.textContent === '批准节点 approve')!
    expect(approval).toBeDefined()
    await act(async () => approval.click())
    expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([['/lumo/api/flows/a/runs/42/nodes/approve/decision', { method: 'POST', body: '{"attempt":2,"decision":"approve"}' }]])
    expect(container.textContent).toContain('等待原执行者继续流程')
    expect(container.textContent).not.toContain('继续当前流程')
  })
  it('only offers safe retry of the latest failed attempt and blocks unknown recovery', async () => {
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') return { status: 'ready' }
      if (path.endsWith('/runs')) return { runs }
      if (path.endsWith('/result')) return { id: 42, status: 'failed', generation: 4, nodes: [{ nodeId: 'fetch', attempt: 1, operator: 'identity', status: 'failed' }, { nodeId: 'fetch', attempt: 2, operator: 'identity', status: 'succeeded' }, { nodeId: 'send', attempt: 1, operator: 'connector.invoke', status: 'unknown' }, { nodeId: 'retry', attempt: 3, operator: 'identity', status: 'failed' }] }
      if (path.endsWith('/waiting')) return { runId: 42, nodes: [] }
      return { operators: [{ name: 'identity', retrySafe: true }, { name: 'connector.invoke', retrySafe: false }] }
    })
    await mount(request as never); await choose('a'); await act(async () => read().click())
    const buttons = [...container.querySelectorAll('button')]
    expect(buttons.some(button => button.textContent === '准备重试 fetch')).toBe(false)
    expect(buttons.some(button => button.textContent === '准备重试 send')).toBe(false)
    expect(buttons.some(button => button.textContent === '继续当前流程')).toBe(false)
    await act(async () => buttons.find(button => button.textContent === '准备重试 retry')!.click())
    expect(request).toHaveBeenCalledWith('/lumo/api/flows/a/runs/42/retry', { method: 'POST', body: '{"nodeId":"retry","attempt":3}' })
  })
  it('queries durable node receipts and never offers automatic replay', async () => {
    const request = vi.fn().mockResolvedValueOnce({ runs }).mockResolvedValueOnce({ id: 42, status: 'failed', flowVersion: 2, nodes: [{ nodeId: 'send', status: 'unknown' }] })
    await mount(request); await choose('a'); await act(async () => read().click())
    expect(container.querySelector('[aria-label="流程执行结果"]')).not.toBeNull()
    expect(request).toHaveBeenCalledWith('/lumo/api/flows/a/runs/42/result')
    expect([...container.querySelectorAll('button')].some(button => button.textContent?.includes('重放'))).toBe(false)
    expect(container.textContent).toContain('不会自动重放')
  })
  it('ignores a late result when selection changes', async () => {
    let resolve!: (value: unknown) => void
    const request = vi.fn().mockImplementation((path: string) => path === '/lumo/api/flows/a/runs' ? Promise.resolve({ runs }) : path.endsWith('/result') ? new Promise(r => { resolve = r }) : path === '/lumo/api/flows/b/runs' ? Promise.resolve({ runs: [] }) : Promise.resolve({ operators: [], runId: 42, nodes: [] }))
    await mount(request); await choose('a'); await act(async () => read().click()); await choose('b')
    expect(container.textContent).toContain('暂无运行记录。')
    await act(async () => resolve({ id: 42, status: 'failed', nodes: [] }))
    expect(container.querySelector('[aria-label="流程执行结果"]')).toBeNull()
  })
})
it('investigates only the selected frozen node and sends no caller-selected receipt identity',async()=>{
 const request=vi.fn(async(path:string,init?:RequestInit)=>{
  if(path.endsWith('/investigate'))return {id:'receipt',connectorId:'connector',operation:'write',state:'unknown',investigations:[]}
  if(path.endsWith('/runs'))return {runs}
  if(path.endsWith('/result'))return {id:42,status:'failed',generation:1,nodes:[{nodeId:'send',attempt:2,operator:'connector.invoke',status:'unknown',executionRef:'receipt'}]}
  if(path.endsWith('/waiting'))return {runId:42,nodes:[]}
  return {operators:[]}
 })
 await mount(request as never);await choose('a');await act(async()=>read().click())
 await act(async()=>[...container.querySelectorAll('button')].find(button=>button.textContent==='读取本步骤外部回执')!.click())
 expect(request).toHaveBeenCalledWith('/lumo/api/flows/a/runs/42/nodes/send/investigate',{method:'POST',body:'{"attempt":2,"action":"read"}'})
 expect(container.textContent).toContain('记录本步骤核查')
 expect(container.textContent).not.toContain('继续当前流程')
})
