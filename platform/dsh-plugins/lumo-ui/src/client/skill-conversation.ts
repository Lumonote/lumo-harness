import { conversationHost, type ConversationHost } from './conversation-host.ts'
import { CLOSE_EVENT, setQuerySurface } from './surface-navigation.ts'

interface DraftBridge { getDraft(): string; setDraft(text: string): void }
let pending: { host: ConversationHost; names: string[] } | undefined

export function appendSkillMentions(bridge: DraftBridge, names: readonly string[]): void {
  const draft = bridge.getDraft()
  const existing = new Set(draft.split(/\s+/u))
  const tokens = [...new Set(names.map(name => '/' + name.replace(/^\/+/, '').trim()).filter(name => name !== '/'))]
    .filter(token => !existing.has(token))
  if (tokens.length) bridge.setDraft(draft + (draft && !/\s$/u.test(draft) ? ' ' : '') + tokens.join(' ') + ' ')
}

/** Main-panel navigation unmounts the composer. Deliver its draft after it remounts. */
export function prepareSkillConversation(names: string[], bridge: DraftBridge | null): boolean {
  if (!names.length) return false
  const host = conversationHost()
  if (!host && !bridge) return false
  if (bridge) appendSkillMentions(bridge, names)
  else pending = { host: host!, names }
  try {
    if (host) {
      host.layout.selectPanel(null)
      const sessions = host.sessions.list.getSnapshot()
      if (!bridge && !sessions.ids.some(id => sessions.byId[id]?.retainedBy?.mainView)) host.uiWorkspace.startSession()
    }
    setQuerySurface(null)
    window.dispatchEvent(new Event(CLOSE_EVENT))
    return true
  } catch (error) { pending = undefined; throw error }
}

export function consumeSkillConversation(bridge: DraftBridge): void {
  const next = pending
  pending = undefined
  // Never carry a draft to another connection/account or submit it automatically.
  if (next && next.host === conversationHost()) appendSkillMentions(bridge, next.names)
}
