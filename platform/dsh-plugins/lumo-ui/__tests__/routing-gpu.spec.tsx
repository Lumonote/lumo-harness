// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GpuMatch } from '../src/client/routing-gpu.tsx'

beforeEach(() => vi.useFakeTimers())
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })
const advance = async (ms = 500) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const button = '进入 GPU 沙箱'
const recommendation = { pool: 'compute', profile: 'gpu2', backend: 'kubernetes', language: 'gpu' }
const profile = { id: 'gpu2', language: 'gpu', cpus: 2, memory_mb: 2048, work_mb: 1024, pids: 50, gpus: 2, actions: ['temporary', 'create', 'run'] }
const inventory = { profiles: [profile, { ...profile, id: 'other' }], residents: [], used: 0, capacity: 4, available: 2, backend: 'kubernetes' }
const all = [{ id: 'docker', title: '本机池' }, { id: 'compute', title: '算力' }]
function service(results: Record<string, unknown> = { pools: { pools: all }, list: inventory, recommend: { recommendation } }) {
  const requests: Record<string, unknown>[] = []
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    requests.push(body)
    expect(path).toBe('/lumo/api/sandboxes')
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).get('X-Lumo-Api-Request')).toBe('1')
    const result = await results[body.action]
    return result instanceof Response ? result : Response.json(result)
  })
  vi.stubGlobal('fetch', fetch)
  return { requests, fetch }
}

it('只发送设备数量、运行方式和部署环境，打开后重新授权并预选模板，不执行任务', async () => {
  const { requests } = service()
  const task = '使用 K8s 临时运行，2 张 GPU；本地文件 secret.txt 中含未公开信息'
  const { rerender } = render(<GpuMatch task="GPU" disabled={false} />)
  await advance(250)
  rerender(<GpuMatch task={task} disabled={false} />)
  await advance(400)
  expect(requests).toEqual([])
  await advance(100)
  expect(requests).toEqual([{ action: 'recommend', task: '2 GPU kubernetes', intent: 'temporary' }])
  rerender(<GpuMatch task={task + ' 参考笔记'} disabled={false} />)
  await advance()
  expect(requests).toHaveLength(1)
  expect(screen.getByText('compute')).toBeTruthy()
  expect(screen.getByText('gpu2')).toBeTruthy()
  click(button)
  await advance(0)
  expect(screen.getByLabelText<HTMLSelectElement>('资源池').value).toBe('compute')
  expect(screen.getByLabelText<HTMLSelectElement>('运行环境').value).toBe('gpu2')
  expect(screen.getByLabelText<HTMLTextAreaElement>('代码').value).toBe('')
  expect(screen.queryByLabelText('任务描述')).toBeNull()
  expect(requests.slice(1)).toEqual([{ action: 'pools' }, { action: 'list', pool: 'compute' }])
  click('返回推荐')
  expect(screen.getByRole('button', { name: button })).toBeTruthy()
  await advance(30_000)
  expect(screen.queryByRole('button', { name: button })).toBeNull()
  expect(screen.getByRole('status').textContent).toContain('已过期')
  expect(requests).toHaveLength(3)
})

it('常驻匹配显卡数与 Docker，未明确创建前不占用资源', async () => {
  const { requests } = service({ recommend: { recommendation: { ...recommendation, backend: 'docker' } },
    pools: { pools: all }, list: { ...inventory, backend: 'docker' } })
  render(<GpuMatch task="两块显卡，Docker 常驻" disabled={false} />)
  await advance()
  click(button)
  await advance(0)
  expect(requests[0]).toEqual({ action: 'recommend', task: '2 GPU docker', intent: 'create' })
  expect(screen.getByLabelText<HTMLSelectElement>('新建环境').value).toBe('gpu2')
  expect(screen.getByRole('button', { name: '创建常驻沙箱' })).toBeTruthy()
  expect(requests).toHaveLength(3)
})

it.each([['一张 H100 GPU', 1], ['A100 GPU', 1], ['4 × A100 GPU', 4], ['十六块显卡', 16]])('从 %s 仅提取卡数，不发送设备型号', async (task, count) => {
  const { requests } = service()
  render(<GpuMatch task={task} disabled={false} />)
  await advance()
  expect(requests).toEqual([{ action: 'recommend', task: count + ' GPU' }])
})

it('已禁用、无 GPU 需求、数量超限、冲突条件和主动取消均不发起请求', async () => {
  const { requests } = service()
  const { rerender } = render(<GpuMatch task="GPU" disabled />)
  await advance()
  for (const task of ['修复界面', '不用 GPU', '需要 129 张显卡', '0 GPU', 'K8s 与 Docker GPU', '临时和常驻 GPU']) {
    rerender(<GpuMatch task={task} disabled={false} />)
    await advance()
  }
  rerender(<GpuMatch task="CUDA" disabled={false} />)
  click('取消匹配')
  await advance()
  expect(requests).toEqual([])
})

it('修改条件会中止查询，迟到的旧结果不能替换当前匹配状态', async () => {
  let resolve!: (result: unknown) => void
  const results: Record<string, unknown> = { recommend: new Promise(done => { resolve = done }) }
  const { fetch, requests } = service(results)
  const { rerender } = render(<GpuMatch task="GPU" disabled={false} />)
  await advance()
  results.recommend = { recommendation: null }
  rerender(<GpuMatch task="GPU x 4" disabled={false} />)
  expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true)
  await advance()
  resolve({ recommendation })
  await advance(0)
  expect(requests[1]).toEqual({ action: 'recommend', task: '4 GPU' })
  expect(screen.getByRole('status').textContent).toContain('没有匹配')
  expect(screen.queryByRole('button', { name: button })).toBeNull()
  results.recommend = { recommendation }
  click('重新匹配')
  await advance()
  expect(screen.getByRole('button', { name: button })).toBeTruthy()
})

it('查询超时及权限拒绝不使用过期或未授权候选', async () => {
  const results: Record<string, unknown> = { recommend: new Promise(() => {}) }
  const { fetch } = service(results)
  render(<GpuMatch task="GPU" disabled={false} />)
  await advance(25_500)
  expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true)
  expect(screen.getByRole('status').textContent).toContain('超时')
  results.recommend = Response.json({ error: 'internal detail' }, { status: 403 })
  click('重新匹配')
  await advance()
  expect(screen.getByRole('status').textContent).toContain('无权查询')
  expect(screen.queryByText(/internal detail/)).toBeNull()
})

it('推荐池权限已撤销时不读取其他资源池', async () => {
  const { requests } = service({ recommend: { recommendation }, pools: { pools: [all[0]] } })
  render(<GpuMatch task="GPU" disabled={false} />)
  await advance()
  click(button)
  await advance(0)
  expect(screen.getByRole('alert').textContent).toContain('推荐资源池已不可用')
  expect(screen.getByLabelText<HTMLSelectElement>('资源池').value).toBe('')
  expect(requests).toEqual([{ action: 'recommend', task: '1 GPU' }, { action: 'pools' }])
})

it.each([
  { profiles: [{ ...profile, gpus: 1 }] },
  { profiles: [{ ...profile, gpu_available: 1 }] },
  { profiles: [{ ...profile, actions: ['create', 'run'] }] },
  { backend: 'docker' }, { profiles: [] }, { available: 0 }, { used: inventory.capacity },
])('推荐资源变化时取消预选并提示重新核对 %j', async patch => {
  const { requests } = service({ recommend: { recommendation }, pools: { pools: all }, list: { ...inventory, ...patch } })
  render(<GpuMatch task="Kubernetes 临时执行 2 GPU" disabled={false} />)
  await advance()
  click(button)
  await advance(0)
  expect(screen.getByRole('alert').textContent).toContain('推荐环境已变化')
  expect(screen.getByLabelText<HTMLSelectElement>('运行环境').value).toBe('')
  expect(screen.queryByText(/已匹配/)).toBeNull()
  expect(requests).toHaveLength(3)
})
