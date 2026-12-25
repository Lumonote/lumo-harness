import { useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ILayout } from '@deepseek-ai/dsh-client-ui-layout/client'

/**
 * The native terminal pane belongs to the active DSH session and is hidden on
 * global panels. Keep the agent workspace in its original center column while
 * the shell makes room for the terminal. A subsequent navigation releases it.
 */
export function createAgentTerminalDock() {
  let anchor: Element | null = null
  let navigation: AbortSignal | undefined
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach(fn => fn())
  const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
  const mount = (node: HTMLSpanElement | null) => {
    if (navigation && !node) return
    anchor = node?.closest('[data-global-panel]') ?? null
    notify()
  }
  const release = () => {
    navigation = undefined
    anchor = null
    notify()
  }
  const split = () => !!navigation
  return {
    Seat: () => <span ref={mount} hidden />,
    Portal({ children }: { children: ReactNode }) {
      const column = useSyncExternalStore(subscribe, () => anchor, () => null)
      const beside = useSyncExternalStore(subscribe, split, () => false)
      return column ? createPortal(<div className="lumo-native-agent-panel" data-terminal-docked={beside || undefined}>{children}</div>, column) : null
    },
    useSplit: () => useSyncExternalStore(subscribe, split, () => false),
    show(layout: ILayout) {
      if (!anchor?.isConnected) return
      if (navigation) return navigation
      const column = anchor
      layout.selectPanel(null)
      anchor = column
      navigation = layout.beginNavigation()
      navigation.addEventListener('abort', release, { once: true })
      notify()
      return navigation
    },
  }
}
