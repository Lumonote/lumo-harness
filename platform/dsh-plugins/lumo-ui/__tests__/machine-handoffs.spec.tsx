// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { MachineHandoffs } from '../src/client/machine-handoffs.tsx'
import { sharePreview } from '../src/client/handoff-context.ts'
import { redactHandoff } from '../src/client/machine-handoff-privacy.tsx'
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

it('用选中的公开文字生成可编辑摘要，单独摘录早期决定并用旧版字段发送', async () => {
  const messages = [
    { role: 'user', text: '其他私有上下文' },
    { role: 'assistant', text: '决定：兼容旧版。只给本机。' },
    ...Array.from({ length: 38 }, () => ({ role: 'assistant', text: '讨论' })),
    { role: 'user', text: '请检查导出' },
    { role: 'assistant', text: '已完成：接口检查\n仓库版本: 42abc\n待办：原建议\n测试证据：未验证导出' },
  ] as const
  const preview = sharePreview({ title: '导出', messages: [...messages] })
  const { requests } = channel(req => req.action === 'list' ? { self, devices: [peer] } : { item: outgoing })
  render(<MachineHandoffs mode="local" onContinue={vi.fn()} initial={preview.initial} earlier={preview.earlier} />)
  await screen.findByLabelText('接收电脑')
  expect(button('展开分享的消息 · 40').getAttribute('aria-expanded')).toBe('false')
  change('接收电脑', peer.node_id)
  change('交接说明', '请复核。')
  fireEvent.click(screen.getByText(/交接摘要（可选）/))
  change('待办', '补充边界测试')
  click('从已选消息提取摘要')
  expect(screen.getByLabelText<HTMLTextAreaElement>('当前目标').value).toBe('请检查导出')
  expect(screen.getByLabelText<HTMLTextAreaElement>('待办').value).toBe('补充边界测试')
  expect(screen.getByLabelText<HTMLTextAreaElement>('测试证据').value).toBe('未验证导出')
  change('查找早期消息', '旧版')
  expect(screen.getByLabelText<HTMLTextAreaElement>('待摘录的文字').value).toBe('决定：兼容旧版。只给本机。')
  change('待摘录的文字', '决定：兼容旧版。')
  click('摘录到摘要')
  change('快照编号', 'snap-example')
  change('已完成', 'x'.repeat(7999))
  expect(button('预览发送').disabled).toBe(true)
  expect(screen.getByText(/摘要合计最多/)).toBeTruthy()
  change('已完成', '已查接口')
  change('发送内容', 'task')
  click('预览发送')
  expect(screen.queryByText(/snap-example/)).toBeNull()
  click('返回编辑')
  change('发送内容', 'conversation')
  click('预览发送')
  expect(screen.getByText(/已完成：已查接口/)).toBeTruthy()
  expect(requests).toHaveLength(1)
  click('确认发送')
  await screen.findByText(/已提交到对方收件箱/)
  const send = requests.find(r => r.action === 'send')!
  expect(send.text).toBe('请复核。\n\n当前目标：请检查导出\n已完成：已查接口\n待办：补充边界测试\n仓库版本：42abc\n测试证据：未验证导出\n快照编号：snap-example\n早期摘录：助手：决定：兼容旧版。')
  expect(send.messages).toHaveLength(40)
  expect(send).not.toHaveProperty('earlier')
  expect(JSON.stringify(send)).not.toMatch(/其他私有上下文|只给本机/)
})

it('发送前标识敏感内容，确认仅对当前预览有效，一键脱敏覆盖标题、摘要、说明与转接原文', async () => {
  const { requests } = channel(req => req.action === 'list' ? { self, devices: [peer] } : { item: outgoing })
  render(<MachineHandoffs mode="local" onContinue={vi.fn()} initial={{
    title: '联系 user@example.com', text: 'token=xyz-hello', messages: [{ role: 'user', text: 'Bearer test.example.abc' }],
  }} />)
  await screen.findByLabelText('接收电脑')
  change('接收电脑', peer.node_id)
  fireEvent.click(screen.getByText(/交接摘要（可选）/))
  change('测试证据', '敏感字段 password="two words"')
  expect(screen.getByRole('alert').textContent).toContain('凭据')
  click('预览发送')
  expect(button('确认发送').disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox'))
  expect(button('确认发送').disabled).toBe(false)
  click('返回编辑')
  click('预览发送')
  expect(button('确认发送').disabled).toBe(true)
  click('返回编辑')
  click('一键脱敏')
  expect(screen.queryByRole('alert')).toBeNull()
  click('预览发送')
  expect(screen.queryByRole('checkbox')).toBeNull()
  click('确认发送')
  await screen.findByText(/已提交到对方收件箱/)
  const send = requests.find(r => r.action === 'send')!
  expect(JSON.stringify(send)).not.toMatch(/user@example|xyz-hello|test\.example|two words/)
  expect(send.title).toContain('【已隐藏】')
  expect(send.text).toContain('测试证据：敏感字段 password=【已隐藏】')
  expect(send.messages).toEqual([{ role: 'user', text: 'Bearer 【已隐藏】' }])
})

it.each([
  { status: 'accepted', label: '处理结果', button: '完成并回传', action: 'complete' },
  { status: 'pending', label: '拒绝原因（可选）', button: '拒绝', action: 'reject' },
] as const)('回传时的 $label 编辑后必须重新确认或脱敏', async ({ status, label, button: submit, action }) => {
  const item = { ...incoming, status }
  const { requests } = channel(req => req.action === 'list' ? { self, inbox: [item] } : { item })
  render(<MachineHandoffs mode="local" onContinue={vi.fn()} />)
  fireEvent.click(await screen.findByText(item.title))
  await screen.findByLabelText(label)
  change(label, '密码：abc123')
  expect(button(submit).disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox'))
  expect(button(submit).disabled).toBe(false)
  change(label, '密码：abc124')
  expect(button(submit).disabled).toBe(true)
  click('一键脱敏')
  expect(button(submit).disabled).toBe(false)
  click(submit)
  await waitFor(() => expect(requests).toContainEqual({ expected_node_id: 'alpha', action, id: item.id, result: '密码：【已隐藏】' }))
})

it('保留时间到期的终态记录刷新后清空详情和草稿入口', async () => {
  let item: HandoffItem = { ...incoming, status: 'completed' }
  channel(req => req.action === 'list' ? { self, inbox: [item] } : { item })
  render(<MachineHandoffs mode="local" onContinue={vi.fn()} />)
  fireEvent.click(await screen.findByText(item.title))
  await screen.findByText('带入草稿继续处理')
  item = { ...item, title: '交接内容已按保留策略清除', text: '' }
  click('刷新')
  await screen.findByText(item.title)
  expect(screen.queryByText(incoming.text!)).toBeNull()
  expect(screen.queryByText('带入草稿继续处理')).toBeNull()
})

it('常见凭据、带认证的 URL 和密钥块脱敏可重复执行，普通地址和测试文本保持原样', () => {
  const text = [
    'https://alice:hello@api.internal/path', 'OPENAI_API_KEY="a b"', 'GitLab glpat-example_token_123',
    '-----BEGIN PRIVATE KEY-----\nhello\n-----END PRIVATE KEY-----', '普通文本 https://git.example.org/a',
  ].join('\n')
  const clean = redactHandoff(text)
  expect(clean).not.toMatch(/alice|hello|example_token|a b|PRIVATE KEY/)
  expect(clean).toContain('普通文本 https://git.example.org/a')
  expect(redactHandoff(clean)).toBe(clean)
})
