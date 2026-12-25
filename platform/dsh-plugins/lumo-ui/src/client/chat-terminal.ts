import { useSyncExternalStore } from 'react'
import { acpTimedCall } from './acp-timed-request.ts'
import { conversationHost } from './conversation-host.ts'
import { createTerminalTabs, type TerminalTabs } from './inline-terminal-tabs.ts'
import type { InlineTerminalModel } from './inline-terminal-screen.tsx'
import { CLOSE_EVENT } from './surface-navigation.ts'

type Launch = {
  signal?: AbortSignal; cwd?: string | undefined; engineId?: string | undefined; sessionId?: string | undefined
  presentation?: 'primary' | 'split'
  label?: string | undefined
}
type Tool = { id: string; label: string }
type Command = { bin: string; args: string[]; path: string }
type Target = { sessionId: string }
type Tab = { id: string; kind: string; contentId: string }
type State = {
  phase: string; writable: boolean
  info?: { cwd: string; origin: string; control: string; shell: { path: string } }
}
interface TerminalView {
  state: { getSnapshot(): State; subscribe(listener: () => void): () => void }
  write(data: string, typed: boolean): void
}
export interface TerminalServices {
  showBesideChat?(): AbortSignal | undefined
  sidebarRight: {
    commandTarget(element: Element | null): Target | undefined
    tabsIn(sessionId: string): Tab[]
    openTabFromTarget(kind: 'terminal', target: Target): void
  }
  webTerminals: {
    view(sessionId: string, key: string, contentId: string): TerminalView
    close?(sessionId: string, key: string, contentId: string): void
  }
  inline?: TerminalTabs
}

const endpoint = '/lumo/api/acp/terminal-tools'
const tools = async () => (await acpTimedCall<{ tools: Tool[] }>(endpoint, {}, 8000, '读取终端工具超时')).tools
const quote = (value: string) => {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f-\x9f]/u.test(value)) throw new Error('终端路径含有控制字符。')
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

// Only a newly created, user-owned shell receives a startup line. The chat
// transcript, draft and model output are never terminal input.
export function startupLine(cwd?: string, command?: Command): string {
  if (cwd && !cwd.startsWith('/')) throw new Error('请先选择有效的项目绝对路径。')
  const actions: string[] = []
  if (cwd) actions.push('cd -- ' + quote(cwd))
  if (command) {
    if (!command.bin.startsWith('/') || !Array.isArray(command.args)) throw new Error('无效的工具入口。')
    actions.push('PATH=' + quote(command.path) + ':"$PATH" ' + [command.bin, ...command.args].map(quote).join(' '))
  }
  const line = actions.join(' && ')
  if (new TextEncoder().encode(line).length > 1000) throw new Error('终端启动路径过长，请在终端中手动启动工具。')
  return line
}

function startInTab(view: TerminalView, line: string, current: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    let dispose = () => {}
    const timer = setTimeout(() => finish('终端连接超时，未执行启动命令。'), 12000)
    const finish = (error?: string) => {
      clearTimeout(timer)
      dispose()
      if (error) reject(new Error(error))
      else resolve()
    }
    const sync = () => {
      const { phase, writable, info } = view.state.getSnapshot()
      if (!current() || ['disconnected', 'failed', 'closed', 'closing'].includes(phase)) return finish('已停止启动，终端已关闭或会话已切换。')
      if (phase !== 'connected' || !writable || !info) return
      if (info.origin !== 'user' || info.control !== 'user' || !/\/(bash|zsh|sh|dash|ksh)$/u.test(info.shell.path)) {
        return finish('已打开终端。当前 Shell 不支持自动启动，请手动输入命令。')
      }
      // Remove the listener before write() to prevent replays on state updates.
      clearTimeout(timer)
      dispose()
      try { view.write(line + '\r', true); resolve() }
      catch (error) { reject(error) }
    }
    dispose = view.state.subscribe(sync)
    sync()
  })
}

export async function openChatTerminal(services: TerminalServices, { cwd, engineId, sessionId, signal, presentation, label }: Launch) {
  const { sidebarRight: sidebar, webTerminals } = services
  if (presentation === 'primary' && (!services.inline || !webTerminals.close)) throw new Error('当前工作台不支持内嵌终端。')
  const command = engineId ? await acpTimedCall<Command>(endpoint, {
    method: 'POST', ...(signal ? { signal } : {}), body: JSON.stringify({ engineId }),
  }, 8000, '读取终端入口超时') : undefined
  signal?.throwIfAborted()
  const line = startupLine(cwd, command)
  let navigation: AbortSignal | undefined
  const owner = presentation === 'primary' ? conversationHost()?.sessions.list.getSnapshot().current : undefined
  let target = owner ? { sessionId: owner } : sidebar.commandTarget(null)
  if (!sessionId && !target) {
    navigation = services.showBesideChat?.()
    if (!navigation) {
      window.dispatchEvent(new Event(CLOSE_EVENT))
      conversationHost()?.layout.selectPanel(null)
    }
    for (let i = 0; i < 40 && !target; ++i) {
      await new Promise(done => setTimeout(done, 50))
      signal?.throwIfAborted()
      target = sidebar.commandTarget(null)
    }
  }
  if (navigation?.aborted || !target || (sessionId && sessionId !== target.sessionId)) throw new Error('请在当前对话中打开终端。')
  const id = target.sessionId
  if (presentation === 'primary' && services.inline) {
    const tabs = services.inline
    // This content identity belongs only to the new center pane, never to a sidebar tab.
    const key = 'lumo-' + crypto.randomUUID()
    const view = webTerminals.view(id, key, key)
    const tab = { id: key, cwd: cwd ?? '', engineId, label: label || engineId || 'Shell',
      model: view as InlineTerminalModel, close: () => webTerminals.close?.(id, key, key) }
    tabs.add(tab)
    try {
      if (line) await startInTab(view, line, () => !signal?.aborted && !navigation?.aborted
        && tabs.getSnapshot().tabs.includes(tab) && tabs.getSnapshot().selected === key && tabs.getSnapshot().visible)
    } catch (error) {
      tabs.close(key)
      throw error
    }
    return
  }
  const before = new Set(sidebar.tabsIn(id).map(tab => tab.contentId))
  sidebar.openTabFromTarget('terminal', target)
  const opened = sidebar.tabsIn(id).find(tab => tab.kind === 'terminal' && !before.has(tab.contentId))
  if (!opened) throw new Error('未能新建终端，请确认当前工作区可使用终端。')
  const { id: tabId, contentId } = opened
  if (line) await startInTab(webTerminals.view(id, tabId, contentId), line,
    () => !signal?.aborted && !navigation?.aborted && sidebar.commandTarget(null)?.sessionId === id
      && sidebar.tabsIn(id).some(tab => tab.kind === 'terminal' && tab.id === tabId && tab.contentId === contentId))
}

let bridge: { inline?: TerminalTabs; tools: typeof tools; open(options: Launch): Promise<void> } | undefined
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export const useChatTerminal = () => useSyncExternalStore(subscribe, () => bridge, () => undefined)
export function installChatTerminal(services: TerminalServices) {
  if (!services.sidebarRight?.commandTarget || !services.webTerminals?.view) return () => {}
  const host = { ...services, inline: createTerminalTabs() }
  const current = { inline: host.inline, tools, open: (options: Launch) => openChatTerminal(host, options) }
  bridge = current
  listeners.forEach(fn => fn())
  return () => { if (current === bridge) { bridge = undefined; listeners.forEach(fn => fn()) } }
}
