// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { TaskSourcesPanel } from '../src/client/task-sources-panel.tsx'

const source = {
  id: 'instance-dev', provider: 'cluster', label: '开发集群', configured: false, setup: '连接集群',
  capabilities: [{ id: 'pods', label: 'Pod 列表', groupLabel: '集群', itemLabel: 'Pod', configured: false, setup: '未开放读取' }],
  fields: [{ key: 'context', label: '上下文' }],
  actions: [
    { id: 'restart', label: '重启', allowed: false, configured: true, fields: [] },
    { id: 'scale', label: '调整副本数', allowed: true, configured: true, fields: [
      { key: 'app', label: '工作负载', required: true }, { key: 'count', label: '副本数量', options: ['1', '2'], required: true },
    ] },
    { id: 'retry', label: '重试任务', allowed: true, configured: false, fields: [], setup: '请指定队列' },
  ],
  profile: { values: { context: 'dev' }, hasSecret: false, permissions: { reads: [], actions: ['scale', 'retry'], roles: ['operator'] } },
}
const preview = () => Response.json({
  confirmationId: 'once', action: 'scale', label: '调整副本数', target: 'dev / service / app',
  input: { app: 'app', count: '2', namespace: 'service' }, phrase: '确认 dev 1234', expiresAt: Date.now() + 60_000,
})
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const checked = (name: string) => (screen.getByRole('checkbox', { name }) as HTMLInputElement).checked
const prepare = () => {
  change('工作负载', 'app')
  change('副本数量', '2')
  click('预览变更')
}
async function mount(item: object = source) {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ sources: [item] }))
  vi.stubGlobal('fetch', request)
  render(<TaskSourcesPanel />)
  await screen.findByText('未开放读取')
  return request
}
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

it('新增实例默认只读，可按操作授权并限制执行角色', async () => {
  const request = await mount({ ...source, id: 'cluster', profile: undefined, actions: source.actions.map(item => ({ ...item, allowed: false })) })
  expect(screen.queryByText('执行操作')).toBeNull()
  click('新增实例')
  expect(checked('Pod 列表')).toBe(true)
  expect(checked('调整副本数')).toBe(false)
  change('实例名称', '新集群')
  change('执行角色', 'admin, operator，admin')
  fireEvent.click(screen.getByRole('checkbox', { name: 'Pod 列表' }))
  fireEvent.click(screen.getByRole('checkbox', { name: '调整副本数' }))
  request.mockResolvedValueOnce(Response.json({ id: source.id })).mockResolvedValueOnce(Response.json({ sources: [source] }))
  click('保存实例')
  await screen.findByText('编辑实例')
  expect(JSON.parse(request.mock.calls[1]![1].body).permissions).toEqual({ reads: [], actions: ['scale'], roles: ['admin', 'operator'] })
  click('编辑实例')
  expect(screen.getByText(source.id)).toBeTruthy()
  expect(checked('Pod 列表')).toBe(false)
  expect(checked('调整副本数')).toBe(true)
  expect((screen.getByLabelText('执行角色') as HTMLInputElement).value).toBe('operator')
})

it('无需读取权限即可预览已授权的变更，核对服务器返回的完整目标与参数后仅提交一次确认', async () => {
  const request = await mount()
  let finish!: (value: Response) => void
  request.mockResolvedValueOnce(preview()).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  expect(screen.queryByText('验证并读取')).toBeNull()
  click('执行操作')
  expect((screen.getByLabelText('操作类型') as HTMLSelectElement).value).toBe('scale')
  prepare()
  await screen.findByText('dev / service / app')
  expect(screen.getByText('service')).toBeTruthy()
  expect(screen.getByText('2')).toBeTruthy()
  expect(request.mock.calls[1]![0]).toBe('/lumo/api/task-sources/instance-dev/prepare')
  expect(JSON.parse(request.mock.calls[1]![1].body)).toEqual({ action: 'scale', input: { app: 'app', count: '2' } })
  change('确认短语', '确认 dev 123')
  click('确认执行')
  expect(request).toHaveBeenCalledTimes(2)
  change('确认短语', '确认 dev 1234')
  click('确认执行')
  click('执行中…')
  expect(request).toHaveBeenCalledTimes(3)
  expect(request.mock.calls[2]![0]).toBe('/lumo/api/task-sources/instance-dev/execute')
  expect(JSON.parse(request.mock.calls[2]![1].body)).toEqual({ confirmationId: 'once', phrase: '确认 dev 1234' })
  finish(Response.json({ message: '已调整副本数。' }))
  await screen.findByText(/已调整副本数。/u)
  expect(screen.queryByText('确认执行')).toBeNull()
  expect(screen.queryByLabelText('确认短语')).toBeNull()
})

it('取消、切换和过期均清除确认，不能执行未授权或未配置的操作', async () => {
  const request = await mount()
  request.mockImplementation(async path => path.endsWith('/cancel') ? Response.json({ ok: true }) : preview())
  click('执行操作')
  prepare()
  await screen.findByLabelText('确认短语')
  click('取消预览')
  expect(screen.queryByText('确认执行')).toBeNull()
  expect(request.mock.calls[2]![0]).toBe('/lumo/api/task-sources/instance-dev/cancel')
  expect(JSON.parse(request.mock.calls[2]![1].body)).toEqual({ confirmationId: 'once' })
  prepare()
  await screen.findByLabelText('确认短语')
  change('操作类型', 'restart')
  expect(request.mock.calls[4]![0]).toBe('/lumo/api/task-sources/instance-dev/cancel')
  expect(screen.queryByText('确认执行')).toBeNull()
  expect(screen.queryByText('预览变更')).toBeNull()
  change('操作类型', 'retry')
  expect(screen.getByText('请指定队列')).toBeTruthy()
  expect(screen.queryByText('预览变更')).toBeNull()
  change('操作类型', 'scale')
  vi.useFakeTimers()
  await act(async () => { prepare() })
  expect(screen.getByLabelText('确认短语')).toBeTruthy()
  act(() => { vi.advanceTimersByTime(61_000) })
  expect(screen.getByText(/确认已过期/u)).toBeTruthy()
  expect(screen.queryByText('确认执行')).toBeNull()
  expect(request.mock.calls.some(([path]) => path.endsWith('/execute'))).toBe(false)
})

it('关闭面板时撤销未提交的预览，已提交的执行请求不撤销', async () => {
  const request = await mount()
  request.mockResolvedValueOnce(preview()).mockResolvedValueOnce(Response.json({ ok: true }))
  click('执行操作')
  prepare()
  await screen.findByLabelText('确认短语')
  click('返回来源')
  expect(request.mock.calls[2]![0]).toMatch(/\/cancel$/u)
  request.mockResolvedValueOnce(preview()).mockImplementationOnce(() => new Promise(() => {}))
  click('执行操作')
  prepare()
  await screen.findByLabelText('确认短语')
  change('确认短语', '确认 dev 1234')
  click('确认执行')
  cleanup()
  expect(request.mock.calls.at(-1)?.[0]).toMatch(/\/execute$/u)
})

it('执行报错时告知先核对外部状态，消耗预览且不自动重试', async () => {
  const request = await mount()
  request.mockResolvedValueOnce(preview()).mockResolvedValueOnce(Response.json({ error: '请求超时' }, { status: 502 }))
  click('执行操作')
  prepare()
  await screen.findByLabelText('确认短语')
  change('确认短语', '确认 dev 1234')
  click('确认执行')
  await screen.findByText(/请求超时.*核对外部状态/u)
  expect(screen.queryByText('确认执行')).toBeNull()
  expect(screen.getByText('预览变更')).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(3)
})
