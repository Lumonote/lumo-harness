// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../src/client/api.ts'
import { visiblePoll } from '../src/client/visible-poll.ts'
import { lazySurface } from '../src/client/lazy-surface.tsx'
import { managementEntries, managementUnavailable } from '../src/client/management-catalog.ts'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('workbench reads and availability', () => {
  it('shares overlapping overview reads, but never across a write or after settlement', async () => {
    const request = vi.fn(async () => Response.json({}))
    vi.stubGlobal('fetch', request)
    const path = '/lumo/api/overview'
    const first = api(path)
    expect(api(path)).toBe(first)
    const write = api('/lumo/api/users', { method: 'POST', body: '{}' })
    const next = api(path)
    expect(next).not.toBe(first)
    await Promise.all([first, next, write])
    await api(path)
    expect(request).toHaveBeenCalledTimes(4)
  })

  it('backs off on failure, suspends while hidden, catches up once and disposes', async () => {
    vi.useFakeTimers()
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    const read = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    const stop = visiblePoll(read, 100)
    try {
      await vi.advanceTimersByTimeAsync(199)
      expect(read).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(101)
      expect(read).toHaveBeenCalledTimes(3)
      hidden.mockReturnValue(true); document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(5000)
      expect(read).toHaveBeenCalledTimes(3)
      hidden.mockReturnValue(false); document.dispatchEvent(new Event('visibilitychange'))
      expect(read).toHaveBeenCalledTimes(4)
    } finally { stop() }
    await vi.advanceTimersByTimeAsync(1000)
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('never overlaps a slow poll with a visibility or online event', async () => {
    vi.useFakeTimers()
    let finish!: () => void
    const read = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    const stop = visiblePoll(read, 100)
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(500)
    expect(read).toHaveBeenCalledTimes(1)
    stop(); finish()
    await vi.advanceTimersByTimeAsync(500)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('retries a rejected page import and retains the original props', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const loader = vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValue(({ name }: { name: string }) => <p>{name}</p>)
    const Page = lazySurface<{ name: string }>(loader)
    const container = document.createElement('div'), root = createRoot(container)
    try {
      expect(loader).not.toHaveBeenCalled()
      await act(async () => root.render(<Page name="资料库" />))
      expect(container.textContent).toContain('重新加载')
      await act(async () => container.querySelector('button')!.click())
      expect(container.textContent).toBe('资料库')
      expect(loader).toHaveBeenCalledTimes(2)
    } finally { await act(async () => root.unmount()) }
  })

  it('explains unavailable links and limits usage to admins', () => {
    const ordinary = { local: false, clusterReady: true, organization: false, platformAdmin: false }
    expect(managementUnavailable('token-usage', ordinary)).toContain('管理员')
    expect(managementUnavailable('progress', { ...ordinary, clusterReady: false })).toContain('集群')
    expect(managementUnavailable('progress', { ...ordinary, local: true })).toContain('服务器连接')
    for (const extra of [{ organization: true }, { platformAdmin: true }]) {
      expect(managementEntries({ ...ordinary, ...extra }).map(item => item.id)).toContain('token-usage')
    }
  })
})
