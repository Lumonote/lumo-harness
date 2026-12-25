import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTerminalTabs } from '../src/client/inline-terminal-tabs.ts'
import { openChatTerminal, startupLine, type TerminalServices } from '../src/client/chat-terminal.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

const command = {
  bin: "/Tools/it's here/cli", path: "/Tools/it's here/bin",
  args: ['--name', "someone's project", '$(date); $HOME & *', ''],
}

describe('terminal startup line', () => {
  it('quotes the working directory, executable, PATH and every argument as separate shell words', () => {
    expect(startupLine("/work/it's mine", command)).toBe(
      "cd -- '/work/it'\\''s mine' && PATH='/Tools/it'\\''s here/bin':\"$PATH\" " +
      "'/Tools/it'\\''s here/cli' '--name' 'someone'\\''s project' '$(date); $HOME & *' ''",
    )
    expect(startupLine()).toBe('')
    expect(startupLine('/work dir')).toBe("cd -- '/work dir'")
    expect(startupLine(undefined, command)).toMatch(/^PATH=/)
  })

  it.each(['\r', '\n', '\x00', '\x1b', '\x7f', '\x85'])('rejects control characters in every input (%j)', char => {
    const unsafe = '/dir' + char + 'next'
    expect(() => startupLine(unsafe)).toThrow()
    expect(() => startupLine('/work', { ...command, bin: unsafe })).toThrow()
    expect(() => startupLine('/work', { ...command, path: unsafe })).toThrow()
    expect(() => startupLine('/work', { ...command, args: ['ok', unsafe] })).toThrow()
  })

  it('rejects relative paths and enforces a byte limit for multibyte paths', () => {
    expect(() => startupLine('relative')).toThrow()
    expect(() => startupLine('/work', { ...command, bin: 'cli' })).toThrow()
    expect(() => startupLine('/' + '项'.repeat(1400))).toThrow(/过长/)
  })
})

type Terminal = ReturnType<TerminalServices['webTerminals']['view']>
type State = ReturnType<Terminal['state']['getSnapshot']>
const user = { cwd: '/home', origin: 'user', control: 'user', shell: { path: '/bin/zsh' } }
const connected = { phase: 'connected', writable: true, info: user }
const launch = { cwd: '/my project', sessionId: 'chat' }

function fixture() {
  let snapshot: State = { phase: 'connecting', writable: false }
  const listeners = new Set<() => void>()
  const notify = (next: State) => {
    snapshot = next
    for (const listener of [...listeners]) listener()
  }
  const write = vi.fn(() => notify(connected))
  const view = vi.fn(() => ({
    state: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    },
    write,
  }))
  const existing = { id: 'existing', kind: 'terminal', contentId: 'old-pty' }
  const fresh = { id: 'new', kind: 'terminal', contentId: 'new-pty' }
  const tabs = [existing]
  const target = { sessionId: 'chat' }
  const openTabFromTarget = vi.fn(() => { tabs.push(fresh) })
  const services: TerminalServices = {
    sidebarRight: { commandTarget: () => target, tabsIn: () => tabs, openTabFromTarget },
    webTerminals: { view },
  }
  return { services, tabs, target, existing, fresh, openTabFromTarget, view, notify, write, listeners }
}

describe('openChatTerminal', () => {
  it('mounts primary terminals in the workspace without opening a sidebar or changing the window', async () => {
    const f = fixture()
    const inline = createTerminalTabs(), close = vi.fn()
    f.services.webTerminals.close = close
    const expanded = vi.fn()
    const host = { ...f.services, inline, sidebarRight: { ...f.services.sidebarRight, enterFullscreen: expanded } }
    const opening = openChatTerminal(host, { ...launch, presentation: 'primary' })
    const [first] = inline.getSnapshot().tabs
    expect(first?.cwd).toBe(launch.cwd)
    expect(f.view).toHaveBeenCalledWith('chat', first!.id, first!.id)
    expect(f.write).not.toHaveBeenCalled()
    f.notify(connected)
    await opening
    expect(f.openTabFromTarget).not.toHaveBeenCalled()
    expect(expanded).not.toHaveBeenCalled()
    inline.hide()
    expect(inline.getSnapshot().visible).toBe(false)
    expect(close).not.toHaveBeenCalled()
    inline.show()
    expect(inline.getSnapshot().tabs[0]).toBe(first)
    expect(f.write).toHaveBeenCalledTimes(1)
    expect(f.view).toHaveBeenCalledTimes(1)
    await openChatTerminal(host, { ...launch, presentation: 'primary', cwd: '/another' })
    expect(inline.getSnapshot().tabs).toHaveLength(2)
    inline.show(first!.id)
    expect(inline.getSnapshot().selected).toBe(first!.id)
    inline.close(first!.id)
    expect(inline.getSnapshot().selected).not.toBe(first!.id)
    expect(close).toHaveBeenCalledExactlyOnceWith('chat', first!.id, first!.id)
    inline.close(inline.getSnapshot().selected)
    expect(inline.getSnapshot().visible).toBe(false)
  })

  it.each(['abort', 'switch', 'close', 'failed'])('never injects startup into a stale inline terminal (%s)', async reason => {
    const f = fixture()
    const inline = createTerminalTabs(), close = vi.fn()
    f.services.webTerminals.close = close
    const controller = new AbortController()
    const opening = openChatTerminal({ ...f.services, inline }, { ...launch, presentation: 'primary', signal: controller.signal })
    if (reason === 'abort') controller.abort()
    if (reason === 'switch') inline.hide()
    if (reason === 'close') inline.close(inline.getSnapshot().selected)
    f.notify(reason === 'failed' ? { phase: 'failed', writable: false } : connected)
    await expect(opening).rejects.toThrow()
    expect(f.write).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(1)
    expect(inline.getSnapshot().tabs).toHaveLength(0)
  })

  it('fails before opening any window if the local host lacks inline terminals', async () => {
    const f = fixture()
    await expect(openChatTerminal(f.services, { ...launch, presentation: 'primary' })).rejects.toThrow('内嵌终端')
    expect(f.openTabFromTarget).not.toHaveBeenCalled()
  })

  it('opens a fresh terminal without typing anything for a plain native chat', async () => {
    const f = fixture()
    await openChatTerminal(f.services, { sessionId: 'chat' })
    expect(f.openTabFromTarget).toHaveBeenCalledWith('terminal', f.target)
    expect(f.view).not.toHaveBeenCalled()
    expect(f.write).not.toHaveBeenCalled()
  })

  it('waits for the new user shell to be writable and unsubscribes before a reentrant write', async () => {
    const f = fixture()
    const opened = openChatTerminal(f.services, launch)
    expect(f.view).toHaveBeenCalledWith('chat', f.fresh.id, f.fresh.contentId)
    f.notify({ ...connected, writable: false })
    f.notify({ phase: 'connected', writable: true })
    expect(f.write).not.toHaveBeenCalled()
    f.notify(connected)
    await opened
    f.notify(connected)
    expect(f.listeners.size).toBe(0)
    expect(f.write).toHaveBeenCalledExactlyOnceWith("cd -- '/my project'\r", true)
  })

  it('requests the selected CLI by id only and writes the resolved command to a ready shell', async () => {
    const f = fixture()
    f.notify(connected)
    const fetch = vi.fn(async () => Response.json(command))
    vi.stubGlobal('fetch', fetch)
    await openChatTerminal(f.services, { ...launch, engineId: 'codex' })
    expect(fetch).toHaveBeenCalledWith('/lumo/api/acp/terminal-tools', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ engineId: 'codex' }),
    }))
    expect(f.write).toHaveBeenCalledExactlyOnceWith(startupLine(launch.cwd, command) + '\r', true)
  })

  it.each([{ origin: 'agent' }, { control: 'agent' }, { shell: { path: '/usr/bin/fish' } }])(
    'refuses to write to an ineligible shell (%j)', async info => {
      const f = fixture()
      f.notify({ ...connected, info: { ...user, ...info } })
      await expect(openChatTerminal(f.services, launch)).rejects.toThrow()
      expect(f.write).not.toHaveBeenCalled()
      expect(f.listeners.size).toBe(0)
    },
  )

  it('never reuses a tab or the same PTY under a new tab id', async () => {
    const f = fixture()
    f.openTabFromTarget.mockImplementation(() => {
      f.tabs.push({ ...f.existing, id: 'another' }, { ...f.fresh, kind: 'files' })
    })
    await expect(openChatTerminal(f.services, launch)).rejects.toThrow(/新建终端/)
    expect(f.view).not.toHaveBeenCalled()
    expect(f.write).not.toHaveBeenCalled()
  })

  it('rejects a stale native chat before creating a tab', async () => {
    const f = fixture()
    f.target.sessionId = 'other'
    await expect(openChatTerminal(f.services, launch)).rejects.toThrow()
    expect(f.openTabFromTarget).not.toHaveBeenCalled()
  })

  it.each(['switch', 'remove', 'disconnected', 'closing', 'closed', 'failed'])(
    'does not write after the target is lost (%s), even if it later reconnects', async reason => {
      const f = fixture()
      const opened = openChatTerminal(f.services, launch)
      if (reason === 'switch') f.target.sessionId = 'other'
      if (reason === 'remove') f.tabs.pop()
      f.notify({ ...connected, phase: ['switch', 'remove'].includes(reason) ? 'connected' : reason })
      await expect(opened).rejects.toThrow()
      f.notify(connected)
      expect(f.write).not.toHaveBeenCalled()
      expect(f.listeners.size).toBe(0)
    },
  )

  it('times out a read-only terminal without leaving a pending write', async () => {
    vi.useFakeTimers()
    const f = fixture()
    f.notify({ ...connected, writable: false })
    const rejected = expect(openChatTerminal(f.services, launch)).rejects.toThrow(/超时/)
    await vi.runAllTimersAsync()
    await rejected
    f.notify(connected)
    expect(f.write).not.toHaveBeenCalled()
    expect(f.listeners.size).toBe(0)
  })
})
