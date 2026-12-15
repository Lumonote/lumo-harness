export interface InboxEntry {
  id: string
  title: string
  category: 'assigned' | 'review' | 'help'
  revision: string
  urgent: boolean
  escalated?: boolean
  read: boolean
  projectId?: string
  commitment?: string
  business?: string
}
export interface InboxPage { items: InboxEntry[]; total: number; unread: number; next_cursor: string }

export function isInboxPage(value: unknown): value is InboxPage {
  if (!value || typeof value !== 'object') return false
  const page = value as Partial<InboxPage>
  return Array.isArray(page.items) && Number.isSafeInteger(page.total) && page.total! >= 0 && Number.isSafeInteger(page.unread) && page.unread! >= 0 && page.unread! <= page.total!
    && typeof page.next_cursor === 'string' && page.items.every(item => item && typeof item.id === 'string' && item.id.length > 0 && typeof item.title === 'string'
      && ['assigned', 'review', 'help'].includes(item.category) && typeof item.revision === 'string' && item.revision.length > 0 && typeof item.read === 'boolean' && typeof item.urgent === 'boolean'
      && (item.escalated === undefined || typeof item.escalated === 'boolean'))
}
