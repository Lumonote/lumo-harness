import type { InlineTerminalModel } from './inline-terminal-screen.tsx'

export type TerminalTab = {
  id: string
  cwd: string
  engineId?: string | undefined
  label: string
  model: InlineTerminalModel
  close(): void
}
type State = { tabs: TerminalTab[]; selected: string; visible: boolean }
export const emptyTerminals: State = { tabs: [], selected: '', visible: false }

/** One window's tabs live independently of the currently selected conversation. */
export function createTerminalTabs() {
  let state = emptyTerminals
  const listeners = new Set<() => void>()
  const update = (next: State) => {
    state = next
    listeners.forEach(listener => listener())
  }
  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    getSnapshot: () => state,
    add(tab: TerminalTab) {
      update({ tabs: [...state.tabs, tab], selected: tab.id, visible: true })
    },
    show(id = state.selected) {
      if (state.tabs.some(tab => tab.id === id)) update({ ...state, selected: id, visible: true })
    },
    hide() {
      if (state.visible) update({ ...state, visible: false })
    },
    close(id: string) {
      const index = state.tabs.findIndex(t => t.id === id)
      const tab = state.tabs[index]
      if (!tab) return
      const tabs = state.tabs.filter(t => t !== tab)
      const selected = id === state.selected ? (tabs[index] ?? tabs.at(-1))?.id ?? '' : state.selected
      update({ tabs, selected, visible: state.visible && !!selected })
      tab.close()
    },
  }
}
export type TerminalTabs = ReturnType<typeof createTerminalTabs>
