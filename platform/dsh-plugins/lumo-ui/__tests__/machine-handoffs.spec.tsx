// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { MachineHandoffs } from '../src/client/machine-handoffs.tsx'
import type { HandoffItem, HandoffRequest, HandoffResponse } from '../src/client/machine-handoff-api.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
const self = { node_id: 'alpha', owner_user_id: 'amy', online: true, os: 'Mac', arch: 'arm64' }
const peer = { ...self, node_id: 'beta', owner_user_id: 'ben', online: false }
const second = { ...self, node_id: 'other' }
const incoming: HandoffItem = {
  id: 'item', title: '数据校对', kind: 'task', text: '<b>外部内容</b>',
  target_id: 'alpha', target_owner: 'amy', source_id: 'beta', source_owner: 'ben',
  status: 'pending', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
}
const outgoing: HandoffItem = { ...incoming, target_id: 'beta', target_owner: 'ben', source_id: 'alpha', source_owner: 'amy' }
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
const click = (name: string) => fireEvent.click(button(name))
type Request = HandoffRequest & { expected_node_id?: string; node_id?: string }
function channel(handle: (body: Request) => HandoffResponse | Response | Promise<Response>) {
  const requests: Request[] = []
  const fetch = vi.fn(async (_path: string, init: RequestInit) => {
    const body: Request = JSON.parse(String(init.body))
    requests.push(body)
    const data = await handle(body)
    return data instanceof Response ? data : Response.json(data)
  })
  vi.stubGlobal('fetch', fetch)
  return { requests, fetch }
}

it('只分享预览过的消息，按账号搜电脑，断线后重试沿用同一请求编号和目标', async () => {
  let sent: HandoffItem | undefined
  let failed = false
  const { requests, fetch } = channel(req => {
    if (req.action === 'list') return { self, devices: [self, peer, second], outbox: sent ? [sent] : [] }
    if (req.action === 'send') {
      if (!failed) { failed = true; return Response.json({ error: 'private' }, { status: 502 }) }
      sent = { ...outgoing, title: req.title!, kind: req.kind!, messages: req.messages!, text: req.text! }
    }
    return { item: sent! }
  })
  const messages = [{ role: 'user', text: '原文', internal: 'hidden' }, { role: 'assistant', text: '不要转发' }] as const
  render(<MachineHandoffs mode="local" onContinue={vi.fn()} initial={{ title: '数据校对', text: '请检查', messages: [...messages] }} />)
  await screen.findByLabelText('搜索电脑')
  expect(requests).toEqual([{ action: 'list' }])
  expect(fetch.mock.calls[0]?.[0]).toBe('/lumo/api/environment/device/handoffs')
  change('搜索电脑', 'BEN')
  expect(screen.queryByRole('option', { name: /other/ })).toBeNull()
  change('接收电脑', 'beta')
  expect(screen.getByText(/对方离线/)).toBeTruthy()
  change('用户消息 1', '精简后的上下文')
  click('移除第 2 条消息')
  click('预览发送')
  expect(requests).toHaveLength(1)
  expect(screen.getByText('alpha · amy → beta · ben')).toBeTruthy()
  expect(screen.getByText('精简后的上下文')).toBeTruthy()
  click('确认发送')
  await screen.findByText('重试原请求')
  expect(screen.queryByText(/private/)).toBeNull()
  click('重试原请求')
  await screen.findByText(/已提交到对方收件箱/)
  const sends = requests.filter(req => req.action === 'send')
  expect(sends).toHaveLength(2)
  expect(sends[0]).toMatchObject({
    request_id: expect.stringMatching(/^[0-9a-f-]{36}$/), expected_node_id: 'alpha', target_id: 'beta', action: 'send',
    title: '数据校对', kind: 'conversation', text: '请检查',
  })
  expect(sends[0]?.messages).toEqual([{ role: 'user', text: '精简后的上下文' }])
  expect(sends[1]).toEqual(sends[0])
})

it('群集切换当前电脑时丢弃旧的收件箱，接收后手动带入草稿、打开沙箱、回传结果', async () => {
  let stale!: (value: Response) => void
  let item = incoming
  const { requests, fetch } = channel(req => {
    if (req.action === 'nodes') return { devices: [self, second] }
    if (req.node_id === 'other') return new Promise(resolve => { stale = resolve })
    if (req.action === 'list') return { self, inbox: [item] }
    if (req.action === 'accept') item = { ...item, status: 'accepted', updated_at: '2026-01-02T00:00:00Z' }
    if (req.action === 'complete') item = { ...item, status: 'completed', result: req.result!, updated_at: '2026-01-03T00:00:00Z' }
    return { item }
  })
  const onContinue = vi.fn(), onSandbox = vi.fn()
  render(<MachineHandoffs mode="cluster" onContinue={onContinue} onSandbox={onSandbox} />)
  await screen.findByLabelText('当前电脑')
  expect(requests).toEqual([{ action: 'nodes' }])
  expect(fetch.mock.calls[0]?.[0]).toBe('/lumo/api/desktop-handoffs')
  change('当前电脑', 'other')
  change('当前电脑', 'alpha')
  await screen.findByText('数据校对')
  await act(async () => stale(Response.json({ self: second })))
  expect(screen.getByLabelText('1 条待接收')).toBeTruthy()
  fireEvent.click(screen.getByText('数据校对'))
  expect((await screen.findByText('<b>外部内容</b>')).tagName).toBe('P')
  expect(screen.queryByText('在沙箱处理')).toBeNull()
  click('接收')
  await screen.findByText('在沙箱处理')
  expect(screen.queryByLabelText('1 条待接收')).toBeNull()
  expect(onContinue).not.toHaveBeenCalled()
  expect(onSandbox).not.toHaveBeenCalled()
  click('在沙箱处理')
  expect(onSandbox).toHaveBeenCalledWith(item)
  click('带入草稿继续处理')
  await screen.findByText('已带入草稿')
  expect(onContinue).toHaveBeenCalledWith(expect.stringMatching(/仅供参考[\s\S]+beta · ben[\s\S]+外部内容/))
  expect(button('完成并回传').disabled).toBe(true)
  change('处理结果', '已复核')
  click('完成并回传')
  await screen.findByText('已复核')
  expect(requests).toContainEqual({ node_id: 'alpha', action: 'complete', id: 'item', result: '已复核' })
  expect(screen.queryByText('在沙箱处理')).toBeNull()
})

it.each([
  { row: incoming, action: 'reject', label: '拒绝', reason: '拒绝原因（可选）', after: '已拒绝', status: 'rejected' },
  { row: { ...incoming, status: 'accepted' }, action: 'fail', label: '回传失败原因', reason: '处理结果', after: '处理失败', status: 'failed' },
  { row: outgoing, action: 'cancel', label: '撤回发送', reason: '', after: '已撤回', status: 'cancelled' },
] as const)('在正确的电脑上操作 $label', async ({ row, action, label, reason, after, status }) => {
  let item: HandoffItem = row
  const { requests } = channel(req => {
    if (req.action === 'list') return { self, [reason ? 'inbox' : 'outbox']: [item] }
    if (req.action === action) item = { ...item, status }
    return { item }
  })
  render(<MachineHandoffs mode="local" onContinue={vi.fn()} onSandbox={vi.fn()} />)
  await screen.findByText('已发送')
  if (!reason) click('已发送')
  fireEvent.click(screen.getByText(item.title))
  await screen.findByText(label)
  expect(!!screen.queryByText('在沙箱处理')).toBe(action === 'fail')
  if (reason) change(reason, '暂时没有权限')
  click(label)
  await screen.findByText(after)
  expect(requests).toContainEqual({ action, id: item.id, expected_node_id: 'alpha', ...(reason && { result: '暂时没有权限' }) })
})

it('发送方可以把已回传的结果带入草稿', async () => {
  const item: HandoffItem = { ...outgoing, result: '核对完毕', status: 'completed' }
  channel(req => req.action === 'list' ? { self, outbox: [outgoing] } : { item })
  const draft = vi.fn()
  render(<MachineHandoffs mode="local" onContinue={draft} />)
  await screen.findByText('已发送')
  click('已发送')
  fireEvent.click(screen.getByText(item.title))
  await screen.findByText('将回执带入草稿')
  expect(draft).not.toHaveBeenCalled()
  click('将回执带入草稿')
  await screen.findByText('已带入草稿')
  expect(draft).toHaveBeenCalledWith(expect.stringContaining('回执：核对完毕'))
})

it('按字节限制上下文，改为任务后不再附带对话，更换接收人后锁定确认', async () => {
  let device = peer
  const { requests } = channel(() => ({ self, devices: [device] }))
  render(<MachineHandoffs mode="local" onContinue={vi.fn()} initial={{
    title: '检查', text: '请帮忙', messages: [{ role: 'assistant', text: '密'.repeat(11000) }],
  }} />)
  await screen.findByText(/合计超过/)
  change('接收电脑', 'beta')
  expect(button('预览发送').disabled).toBe(true)
  change('发送内容', 'task')
  click('预览发送')
  expect(screen.queryByText(/密密/)).toBeNull()
  device = { ...peer, owner_user_id: 'new' }
  click('刷新')
  await waitFor(() => expect(button('确认发送').disabled).toBe(true))
  click('返回编辑')
  expect(screen.getByLabelText<HTMLSelectElement>('接收电脑').value).toBe('')
  expect(requests).toEqual([{ action: 'list' }, { action: 'list', expected_node_id: 'alpha' }])
})

it('未选择对话时可独立发送任务，在对方接收前可撤回', async () => {
  let sent = false
  const { requests } = channel(req => {
    if (req.action === 'list') return { self, devices: [peer], outbox: sent ? [outgoing] : [] }
    if (req.action === 'send') sent = true
    return { item: outgoing }
  })
  render(<MachineHandoffs mode="local" onContinue={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: '新建' }))
  change('接收电脑', peer.node_id)
  change('标题', outgoing.title)
  expect(button('预览发送').disabled).toBe(true)
  change('任务说明', outgoing.text!)
  click('预览发送')
  click('确认发送')
  await screen.findByText('撤回发送')
  const sentRequest = requests.find(req => req.action === 'send')
  expect(sentRequest).toMatchObject({ kind: 'task', text: outgoing.text, title: outgoing.title, target_id: peer.node_id })
  expect(sentRequest).not.toHaveProperty('messages')
})

it('接收对话后可按原顺序带入用户与助手消息，不提供任务沙箱入口', async () => {
  const item: HandoffItem = {
    ...incoming, status: 'accepted', kind: 'conversation',
    messages: [{ role: 'user', text: '本周报表' }, { role: 'assistant', text: '请提供对应数据' }],
  }
  channel(req => {
    if (req.action === 'nodes') return { devices: [self] }
    return req.action === 'list' ? { self, inbox: [item] } : { item }
  })
  const onContinue = vi.fn()
  render(<MachineHandoffs mode="cluster" onContinue={onContinue} onSandbox={vi.fn()} />)
  fireEvent.click(await screen.findByText(item.title))
  await screen.findByText('带入草稿继续对话')
  expect(screen.queryByText('在沙箱处理')).toBeNull()
  expect(onContinue).not.toHaveBeenCalled()
  click('带入草稿继续对话')
  await screen.findByText('已带入草稿')
  expect(onContinue).toHaveBeenCalledWith(expect.stringMatching(/用户：本周报表[\s\S]+助手：请提供对应数据/))
})
