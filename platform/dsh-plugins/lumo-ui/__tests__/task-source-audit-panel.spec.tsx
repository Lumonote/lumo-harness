// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { TaskSourcesPanel } from '../src/client/task-sources-panel.tsx'

vi.mock('../src/client/conversation-dock.tsx', () => ({ useNativeConversationBridge: () => undefined }))

const platform = {
  id: 'k8s', provider: 'k8s', label: 'Kubernetes', setup: '连接集群', configured: false,
  capabilities: [{ id: 'pods', label: 'Pod 列表', configured: false }],
  actions: [{ id: 'restart', label: '滚动重启', configured: true, allowed: true }],
}
const instance = { ...platform, id: 'instance-dev', label: '测试集群', profile: { values: {} } }
const chat = {
  id: 'record-3', at: 1700000000300, realm: 'main', userId: 'ops', operation: 'execute', status: 'denied',
  requestId: 'req-3', channel: 'chat', instance: instance.id, provider: platform.id, action: 'restart',
  sessionId: 's-chat', resource: 'test/checkout', code: 'not_allowed',
}
const panel = {
  id: 'record-2', at: 1700000000200, realm: 'main', userId: 'ops', operation: 'read', status: 'succeeded',
  requestId: 'req-2', channel: 'panel', instance: 'instance-gone', provider: platform.id, action: 'pods',
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
function open(catalog = Response.json({ sources: [platform, instance] })) {
  const request = vi.fn().mockResolvedValueOnce(catalog)
  vi.stubGlobal('fetch', request)
  render(<TaskSourcesPanel />)
  return request
}
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('仅在打开审计页时读取，按当前实例名称和历史 ID 筛选，可核对对话请求与拒绝原因', async () => {
  const request = open()
  await screen.findByText('连接集群')
  expect(request).toHaveBeenCalledTimes(1)
  request.mockResolvedValueOnce(Response.json({ entries: [{ ...chat, input: 'private' }, panel] }))
  click('操作审计')
  await screen.findByText('最近 2 条记录 · 匹配 2 条')
  expect(request.mock.calls[1]?.[0]).toBe('/lumo/api/task-sources/audit')
  expect(request.mock.calls[1]?.[1]).toMatchObject({ cache: 'no-store' })
  expect(screen.getByText('Kubernetes · 测试集群 · test/checkout')).toBeTruthy()
  expect(screen.getByText('Kubernetes · instance-gone')).toBeTruthy()
  expect(screen.queryByText(/private/u)).toBeNull()
  expect(screen.getByText('已拒绝', { selector: 'span' }).closest('details')).toBeTruthy()
  fireEvent.click(screen.getByText('执行 · 滚动重启'))
  for (const text of ['s-chat', 'req-3', 'not_allowed', 'instance-dev']) expect(screen.getByText(text).closest('details')?.open).toBe(true)
  change('操作来源', 'panel')
  expect(screen.queryByText('执行 · 滚动重启')).toBeNull()
  expect(screen.getByText('读取 · Pod 列表')).toBeTruthy()
  change('操作结果', 'denied')
  expect(screen.getByText('没有符合条件的审计记录。')).toBeTruthy()
  change('操作来源', '')
  for (const term of ['滚动重启', '测试集群', 'S-CHAT', 'instance-dev', 'REQ-3', 'checkout']) {
    change('搜索审计记录', term)
    expect(screen.getByText('最近 2 条记录 · 匹配 1 条')).toBeTruthy()
  }
  expect(request).toHaveBeenCalledTimes(2)
  request.mockResolvedValueOnce(Response.json({ entries: [] }))
  click('刷新记录')
  await screen.findByText('暂无审计记录。')
  expect(screen.queryByText('执行 · 滚动重启')).toBeNull()
  click('来源设置')
  expect(screen.getByText('连接集群')).toBeTruthy()
})

it('实例配置不可用时仍能浏览历史记录，审计读取失败或记录无效时可重试且不暴露响应', async () => {
  const request = open(Response.json({ error: '实例不可用' }, { status: 503 }))
  await screen.findByText(/实例不可用/u)
  request.mockResolvedValueOnce(Response.json({ error: 'private' }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ entries: [{ ...chat, at: 'private' }] }))
    .mockResolvedValueOnce(Response.json({ entries: [chat] }))
  click('操作审计')
  for (let attempt = 0; attempt < 2; attempt++) {
    await screen.findByText(/无法加载审计记录/u)
    expect(screen.queryByText(/private/u)).toBeNull()
    click('重试')
  }
  await screen.findByText('执行 · restart')
  expect(screen.getByText('k8s · instance-dev · test/checkout')).toBeTruthy()
})

it('离开审计页时终止尚未完成的加载', async () => {
  const request = open()
  await screen.findByText('连接集群')
  request.mockReturnValueOnce(new Promise(() => {}))
  click('操作审计')
  expect(screen.getByText('正在加载审计记录…')).toBeTruthy()
  click('来源设置')
  expect(request.mock.calls[1]?.[1].signal.aborted).toBe(true)
})
