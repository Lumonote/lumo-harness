// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watchAskUpdates } from '../src/client/ask-refresh.ts'

class Events {
  static all: Events[] = []
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  listeners = new Map<string, (event: MessageEvent) => void>()
  closed = false
  constructor() { Events.all.push(this) }
  addEventListener(type: string, listener: (event: MessageEvent) => void) { this.listeners.set(type, listener) }
  close() { this.closed = true }
  emit(id: string) { this.listeners.get('ask.created')?.({ lastEventId: id } as MessageEvent) }
}

describe('Ask refresh recovery', () => {
  let dispose: (() => void) | undefined
  beforeEach(() => {
    vi.useFakeTimers(); Events.all = []
    vi.stubGlobal('EventSource', Events)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  })
  afterEach(() => { dispose?.(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('reconnects with bounded backoff and reloads authoritative state after reconnect', async () => {
    const refresh = vi.fn(async () => {}); const status = vi.fn()
    dispose = watchAskUpdates(refresh, status)
    Events.all[0]!.onerror?.()
    expect(Events.all[0]!.closed).toBe(true)
    expect(status).toHaveBeenLastCalledWith('reconnecting')
    await vi.advanceTimersByTimeAsync(1000)
    expect(Events.all).toHaveLength(2)
    Events.all[1]!.onerror?.()
    await vi.advanceTimersByTimeAsync(1999)
    expect(Events.all).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    Events.all[2]!.onopen?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(status).toHaveBeenLastCalledWith('live')
  })

  it('deduplicates events and coalesces a burst during an in-flight refresh', async () => {
    let release!: () => void
    const refresh = vi.fn(() => new Promise<void>(resolve => { release = resolve }))
    dispose = watchAskUpdates(refresh, () => {})
    Events.all[0]!.emit('1'); Events.all[0]!.emit('1'); Events.all[0]!.emit('2')
    expect(refresh).toHaveBeenCalledTimes(1)
    release(); await vi.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(2)
    release(); await vi.advanceTimersByTimeAsync(0)
    Events.all[0]!.emit('2')
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('pauses hidden tabs, catches up on return, and disposes all timers', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    const refresh = vi.fn(async () => {})
    dispose = watchAskUpdates(refresh, () => {})
    visibility.mockReturnValue('hidden'); document.dispatchEvent(new Event('visibilitychange'))
    expect(Events.all[0]!.closed).toBe(true)
    await vi.advanceTimersByTimeAsync(120000)
    expect(refresh).not.toHaveBeenCalled()
    visibility.mockReturnValue('visible'); document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(1)
    dispose(); dispose = undefined
    await vi.advanceTimersByTimeAsync(120000)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(Events.all.every(source => source.closed)).toBe(true)
  })

  it('polls when SSE is unavailable and survives failed refreshes', async () => {
    vi.stubGlobal('EventSource', undefined)
    const refresh = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
    const status = vi.fn()
    dispose = watchAskUpdates(refresh, status)
    expect(status).toHaveBeenLastCalledWith('polling')
    await vi.advanceTimersByTimeAsync(60000)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('falls back to polling when opening an event stream throws', async () => {
    vi.stubGlobal('EventSource', class { constructor() { throw new Error('blocked') } })
    const refresh = vi.fn(async () => {}); const status = vi.fn()
    expect(() => { dispose = watchAskUpdates(refresh, status) }).not.toThrow()
    expect(status).toHaveBeenLastCalledWith('polling')
    await vi.advanceTimersByTimeAsync(30000)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('accepts event IDs reused after a server restart and reconnect', async () => {
    const refresh = vi.fn(async () => {})
    dispose = watchAskUpdates(refresh, () => {})
    Events.all[0]!.emit('1'); await vi.advanceTimersByTimeAsync(0)
    Events.all[0]!.onerror?.(); await vi.advanceTimersByTimeAsync(1000)
    Events.all[1]!.onopen?.(); await vi.advanceTimersByTimeAsync(0)
    Events.all[1]!.emit('1'); await vi.advanceTimersByTimeAsync(0)
    expect(refresh).toHaveBeenCalledTimes(3)
  })
})
