// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { RoomUsageMenu } from '../src/client/room-usage-menu.tsx'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
const engines = [{ id: 'codex', label: 'Codex' }, { id: 'workbuddy', label: 'WorkBuddy' }]
const trigger = () => screen.getByRole('button', { name: '使用量' })
const response = () => {
  const codex = {
    engineId: 'codex', plan: 'Pro', updatedAt: new Date().toISOString(),
    windows: [
      { label: '5 小时', usedPercent: 0 },
      { label: '每周', usedPercent: 52, resetsAt: new Date(Date.now() + 111 * 3600_000).toISOString() },
    ],
  }
  return Response.json({ engines: [{ engineId: 'workbuddy', windows: [], reason: '此工具未提供账户用量' }, codex, codex] })
}

it('loads on demand, shows distinct tools and all periods, and separates missing usage from zero', async () => {
  const request = vi.fn(async () => response())
  vi.stubGlobal('fetch', request)
  render(<RoomUsageMenu engines={engines} roomId="room-one" />)
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(trigger())
  const list = within(await screen.findByRole('group', { name: '本群工具' }))
  expect(request).toHaveBeenCalledWith('/lumo/api/acp/rooms/room-one/usage', expect.objectContaining({ signal: expect.anything() }))
  expect(list.getAllByRole('button')).toHaveLength(2)
  expect(list.getByRole('button', { name: /Codex.*Pro.*每周.*52%/ }).getAttribute('aria-pressed')).toBe('true')
  const details = within(screen.getByRole('region', { name: 'Codex 用量详情' }))
  expect(details.getByText('4天 15小时后重置')).toBeDefined()
  expect(details.getByRole('meter', { name: '每周已用' }).getAttribute('aria-valuenow')).toBe('52')
  expect(details.getByRole('meter', { name: '5 小时已用' }).getAttribute('aria-valuenow')).toBe('0')
  fireEvent.click(list.getByRole('button', { name: /WorkBuddy.*用量不可用/ }))
  expect(screen.queryByRole('meter')).toBeNull()
  expect(screen.getByText('此工具未提供账户用量')).toBeDefined()
  expect(request).toHaveBeenCalledTimes(1)
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(trigger())
})

it('retains the last reading when refresh fails, and retries without inventing values', async () => {
  const request = vi.fn().mockResolvedValueOnce(response())
    .mockResolvedValueOnce(Response.json({ error: '网络连接失败' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ engines: [{ engineId: 'codex', windows: [{ usedPercent: null, label: '每周' }] }] }))
  vi.stubGlobal('fetch', request)
  render(<RoomUsageMenu engines={engines} roomId="room-one" />)
  fireEvent.click(trigger())
  await screen.findByRole('meter', { name: '每周已用' })
  fireEvent.click(screen.getByRole('button', { name: '刷新使用量' }))
  expect((await screen.findByRole('alert')).textContent).toContain('仍显示上次结果')
  expect(screen.getByRole('meter', { name: '每周已用' })).toBeDefined()
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  await waitFor(() => expect(screen.queryByRole('meter')).toBeNull())
  expect(screen.getByText('用量不可用')).toBeDefined()
  fireEvent.pointerDown(document.body)
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('cancels the pending read on close and ignores late results when opened again', async () => {
  let complete!: (response: Response) => void
  const request = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { complete = resolve }))
    .mockResolvedValueOnce(Response.json({ engines: [] }))
  vi.stubGlobal('fetch', request)
  render(<RoomUsageMenu engines={engines} roomId="room-two" />)
  fireEvent.click(trigger())
  fireEvent.click(screen.getByRole('button', { name: '关闭使用量' }))
  expect(request.mock.calls[0]![1].signal.aborted).toBe(true)
  fireEvent.click(trigger())
  await screen.findByText('本群暂无可查看的工具。')
  await act(async () => complete(response()))
  expect(screen.queryByRole('meter')).toBeNull()
})
