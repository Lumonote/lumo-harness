import type { Context } from '@deepseek-ai/cordis'
import type { ComponentType } from 'react'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { createAgentTerminalDock } from './agent-terminal-dock.tsx'
import { ConversationCatalog } from './conversation-catalog.tsx'
import { installConversationHost, type ConversationHost } from './conversation-host.ts'
import { lazySurface } from './lazy-surface.tsx'
import { MembersIcon, SettingsIcon } from './chat-icons.tsx'
import { installChatTerminal, type TerminalServices } from './chat-terminal.ts'
import { ChatTerminalButton } from './chat-terminal-button.tsx'
import { Glyph } from './surface-shell.tsx'
import { querySurface, registerNativeSurface, setQuerySurface } from './surface-navigation.ts'

const RoleRoomSurface = lazySurface(() => import('./role-room-surface.tsx').then(m => m.RoleRoomSurface))

/** Public shell slots own layout; engine-specific views occupy only the main column. */
export function installNativeWorkbench(ctx: Context, Navigation: ComponentType<{ wide: boolean }>, ExpertSkills: ComponentType<{ onClose: () => void }>) {
  const dock = createAgentTerminalDock()
  if (typeof location !== 'undefined' && ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)) {
    ctx.inject(['sidebarRight', 'webTerminals', 'layout'], scope => {
      const services = { showBesideChat: () => dock.show(scope.get('layout')!), sidebarRight: scope.get('sidebarRight'), webTerminals: scope.get('webTerminals') } as unknown as TerminalServices
      scope.effect(() => installChatTerminal(services), 'lumo: conversation terminals')
      scope.slots.inject('conversation.input.right', () => scope.slots.register({
        name: 'conversation.input.right', id: 'lumo-terminal', label: '打开终端', order: 40,
      }, ({ sessionId }) => <ChatTerminalButton native sessionId={sessionId} />))
    })
  }
  ctx.inject(['sessions', 'workspaces', 'uiWorkspace', 'layout'], scope => {
    // The plugin's combined host/client check sees the Host sessions declaration.
    // This file only runs on the Client; validate the public Client face before installing.
    const source = { sessions: scope.get('sessions'), workspaces: scope.get('workspaces') ?? scope.workspaces, uiWorkspace: scope.get('uiWorkspace') ?? (scope as unknown as Pick<ConversationHost, 'uiWorkspace'>).uiWorkspace, layout: scope.get('layout') } as unknown as ConversationHost
    if (Object.values(source).some(value => !value)) return
    if (typeof source.sessions.list?.getSnapshot !== 'function') return
    scope.effect(() => installConversationHost(source), 'lumo: native conversation directory')
    scope.slots.inject('sidebar.workspaces', () => scope.slots.register({ name: 'sidebar.workspaces', priority: -10 }, props => <ConversationCatalog {...props} terminalDocked={dock.useSplit()} />))
    const agentPanel = 'lumo-agents' as MainPanelId
    const expertPanel = 'lumo-skillhub' as MainPanelId
    scope.slots.inject('main', function* () {
      const Agent = () => <RoleRoomSurface embedded onClose={() => source.layout.selectPanel(null)} />
      if (typeof scope.get('layout')?.beginNavigation === 'function' && scope.slots.spec?.('shell.overlay')) {
        yield scope.slots.register({ name: 'shell.overlay', id: 'lumo-agent-dock', order: 90 }, () => <dock.Portal><Agent /></dock.Portal>)
        yield scope.slots.register({ name: 'main', key: agentPanel }, dock.Seat)
      } else {
        yield scope.slots.register({ name: 'main', key: agentPanel }, () => <div className="lumo-native-agent-panel"><Agent /></div>)
      }
      yield scope.slots.register({ name: 'main', key: 'lumo-navigation' as MainPanelId }, () => <Navigation wide />)
      yield scope.slots.register({ name: 'main', key: expertPanel }, () => <ExpertSkills onClose={() => source.layout.selectPanel(null)} />)
      yield registerNativeSurface('agents', () => { setQuerySurface(null); source.layout.selectPanel(agentPanel) })
      if (querySurface() === 'agents') { setQuerySurface(null); source.layout.selectPanel(agentPanel) }
    })
    scope.slots.inject('sidebar.panellist', function* () {
      yield scope.slots.register({ name: 'sidebar.panellist', id: agentPanel, order: 20, label: '对话与群组' }, () => <MembersIcon size={18} />)
      yield scope.slots.register({ name: 'sidebar.panellist', id: expertPanel, order: 25, label: '专家与技能' }, ({ size }: { size: number }) => <Glyph surface="skills" size={size} />)
      yield scope.slots.register({ name: 'sidebar.panellist', id: 'lumo-navigation', order: 30, label: '工作台' }, () => <SettingsIcon size={18} />)
    })
  })
}
