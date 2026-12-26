import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { useChatTerminal } from './chat-terminal.ts'
import { emptyTerminals, type TerminalTabs } from './inline-terminal-tabs.ts'
import { EngineLogo } from './engine-logo.tsx'
import { ChatTerminalButton } from './chat-terminal-button.tsx'
import { CloseIcon } from './chat-icons.tsx'
import { lazySurface } from './lazy-surface.tsx'
import type { InlineTerminalModel } from './inline-terminal-screen.tsx'
import './inline-terminal-workspace.css'

const Screen = lazySurface<{ model: InlineTerminalModel; visible: boolean }>(
  () => import('./inline-terminal-screen.tsx').then(m => m.InlineTerminalScreen),
  { label: '本机终端' },
)
const idle = () => () => {}
const empty = () => emptyTerminals

/** Keep both renderers mounted. Returning to a conversation never replays CLI input. */
export function useWorkspaceTerminals(context?: { cwd: string; engineIds: string[] }) {
  const tabs = useChatTerminal()?.inline
  const state = useSyncExternalStore(tabs?.subscribe ?? idle, tabs?.getSnapshot ?? empty, empty)
  useLayoutEffect(() => () => tabs?.hide(), [tabs])
  const current = state.tabs.find(tab => tab.id === state.selected)
  const matching = !context || current?.cwd === context.cwd ? current : state.tabs.find(tab => tab.cwd === context.cwd)
  return {
    active: state.visible,
    hide: tabs?.hide,
    toggle: tabs && (state.tabs.length || context) ? <div className="lumo-view-toggle" role="group" aria-label="对话视图">
      <button type="button" aria-pressed={!state.visible} onClick={tabs.hide}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 3h10a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H9l-5 3v-3a3 3 0 0 1-2-3V6a3 3 0 0 1 3-3Z" /></svg>聊天
      </button>
      <ChatTerminalButton cwd={context?.cwd} engineIds={context?.engineIds}
        switchView={{ visible: state.visible, resume: matching ? () => tabs.show(matching.id) : undefined }} />
    </div> : null,
    panel: tabs && state.tabs.length ? <TerminalPanel tabs={tabs} state={state} /> : null,
  }
}

function TerminalPanel({ tabs, state }: { tabs: TerminalTabs; state: typeof emptyTerminals }) {
  const selected = state.tabs.find(tab => tab.id === state.selected)
  const activeTab = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (state.visible) activeTab.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [state.visible, state.selected])
  return <section className="lumo-inline-terminals" hidden={!state.visible} aria-label="项目终端">
    <div className="lumo-terminal-tabs" role="group" aria-label="终端标签">
      <div className="lumo-terminal-tab-list">{state.tabs.map(tab => {
        const folder = tab.cwd.split('/').filter(Boolean).at(-1) || tab.cwd
        return <div key={tab.id} ref={tab === selected ? activeTab : null} data-current={tab.id === state.selected || undefined}>
          <button type="button" title={tab.cwd} onClick={() => tabs.show(tab.id)} aria-pressed={tab.id === state.selected}>
            {tab.engineId ? <EngineLogo engineId={tab.engineId} small /> : null}
            <strong>{tab.label}</strong><span>{folder}</span>
          </button>
          <button type="button" aria-label={'关闭终端 ' + tab.label} title="关闭终端并结束进程"
            onClick={() => { if (window.confirm('关闭终端会结束其中正在运行的进程。确认关闭？')) tabs.close(tab.id) }}>
            <CloseIcon size={14} />
          </button>
        </div>
      })}</div>
      {selected ? <ChatTerminalButton addTab cwd={selected.cwd} engineIds={selected.engineId ? [selected.engineId] : []} /> : null}
    </div>
    {state.tabs.map(tab => <div key={tab.id} className="lumo-terminal-page" hidden={tab.id !== state.selected}>
      <Screen model={tab.model} visible={state.visible && tab.id === state.selected} />
    </div>)}
  </section>
}
