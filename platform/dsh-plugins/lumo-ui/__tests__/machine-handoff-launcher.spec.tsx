// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { MachineHandoffLauncher } from '../src/client/machine-handoff-launcher.tsx'
import { appendHandoff, nativeText, sharePreview } from '../src/client/handoff-context.ts'
import { handoffRequest } from '../src/client/machine-handoff-api.ts'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('only projects committed public text from the native session and fits a UTF-8 budget', () => {
  const content = [{ type: 'text', text: '你好' }, { type: 'file', text: 'private.png' }]
  const data = { content, source: { kind: 'user' } }
  const message = { content: [{ type: 'text', text: '完成' }, { type: 'reasoning', text: 'secret' }, { type: 'tool-call', text: 'token' }] }
  const messages = nativeText([
    { event: { type: 'user/message', data: { content, source: { kind: 'agent-instructions' } } } },
    { event: { type: 'user/message', data } },
    { event: { type: 'assistant/attempt', data: { message } } },
    { event: { type: 'assistant/message', data: { message } } },
    { event: { type: 'tool/result', data } },
  ])
  expect(messages).toEqual([{ role: 'user', text: '你好' }, { role: 'assistant', text: '完成' }])
  const preview = sharePreview({ title: 'x', messages: Array(30).fill(messages).flat() })
  expect(preview.partial).toBe(true)
  expect(preview.initial?.messages).toHaveLength(40)
  expect(preview.earlier).toHaveLength(20)
  expect(sharePreview({ title: 'sandbox', messages: Array(30).fill(messages).flat() }, false).earlier).toEqual([])
  const huge = sharePreview({ title: '📦'.repeat(200), messages: [{ role: 'user', text: '你好📦'.repeat(12000) }] })
  expect(Array.from(huge.initial!.title)).toHaveLength(120)
  const clipped = huge.initial!.messages[0]!.text
  expect(Buffer.byteLength(clipped)).toBeLessThanOrEqual(24576)
  expect(clipped).not.toContain('�')
  expect(appendHandoff('原草稿', '新内容')).toBe('原草稿\n\n新内容')
  expect(() => appendHandoff('已满', '外部内容', 3)).toThrow('草稿')
})

it('opens the cluster inbox in a separate dialog and only appends after an explicit click', async () => {
  const set = vi.fn(), submit = vi.fn()
  const device = { node_id: 'mine', owner_user_id: 'alice', os: 'mac', online: true }
  const item = { id: 'accepted', title: '回归检查', text: '测试说明', kind: 'task', source_owner: 'bob',
    source_id: 'other', target_id: 'mine', target_owner: 'alice', status: 'accepted', updated_at: '2026-01-01' }
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    if (path === '/lumo/api/capabilities') return Response.json({ deploymentMode: 'cluster', clusterReady: true })
    if (path === '/lumo/api/sandboxes') {
      expect(JSON.parse(String(init.body))).toEqual({ action: 'pools' })
      return Response.json({ pools: [] })
    }
    expect(path).toBe('/lumo/api/desktop-handoffs')
    expect(new Headers(init.headers).get('X-Lumo-Api-Request')).toBe('1')
    const request = JSON.parse(String(init.body))
    if (request.action === 'nodes') return Response.json({ devices: [device] })
    expect(request.node_id).toBe('mine')
    if (request.action === 'list') return Response.json({ self: device, inbox: [item] })
    expect(request.action).toBe('get')
    return Response.json({ item })
  })
  vi.stubGlobal('fetch', fetch)
  render(<form onSubmit={submit}><MachineHandoffLauncher onContinue={set} /></form>)
  expect(fetch).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '跨电脑协作' }))
  fireEvent.click(await screen.findByText('回归检查', {}, { timeout: 4000 }))
  const button = await screen.findByRole('button', { name: '带入草稿继续处理' })
  expect(set).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByRole('button', { name: '在沙箱处理' }))
  expect(await screen.findByRole('dialog', { name: '集群沙箱' })).toBeTruthy()
  fireEvent.click(await screen.findByRole('button', { name: '返回任务' }))
  expect(button.isConnected).toBe(true)
  fireEvent.click(button)
  expect(set).toHaveBeenCalledWith(expect.stringContaining('测试说明'))
  expect(submit).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('binds the local device at discovery and rejects mismatched replies or arbitrary error messages', async () => {
  const request = vi.fn(async () => Response.json({ self: { node_id: 'b' } }))
  vi.stubGlobal('fetch', request)
  await handoffRequest('local', '', { action: 'list' })
  expect(request).toHaveBeenCalledWith('/lumo/api/environment/device/handoffs', expect.objectContaining({ body: '{"action":"list"}' }))
  await expect(handoffRequest('local', 'a', { action: 'list' })).rejects.toThrow('变化')
  expect(request).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ body: '{"action":"list","expected_node_id":"a"}' }))
  await expect(handoffRequest('local', '', { action: 'send' })).rejects.toThrow('选择')
  expect(request).toHaveBeenCalledTimes(2)
  request.mockResolvedValueOnce(Response.json({ error: 'secret' }, { status: 502 }))
  await expect(handoffRequest('cluster', 'a', { action: 'get', id: 'x' })).rejects.toThrow('设备通道')
})

it('本机沙箱独立打开，不请求集群设备，也不自动把对话发给执行节点', async () => {
  const fetch = vi.fn(async (path: string, init: RequestInit) => {
    expect(path).toBe('/lumo/api/sandboxes')
    expect(JSON.parse(String(init.body))).toEqual({ action: 'pools' })
    return Response.json({ pools: [] })
  })
  vi.stubGlobal('fetch', fetch)
  render(<MachineHandoffLauncher mode="local" sandbox share={() => ({ title: '本机', messages: [{ role: 'user', text: '本机私有任务' }] })} />)
  fireEvent.click(screen.getByRole('button', { name: '本机沙箱' }))
  expect(await screen.findByRole('dialog', { name: '本机沙箱' })).toBeTruthy()
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
})
