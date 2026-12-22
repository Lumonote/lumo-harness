export interface InboxEntry {
  id: string
  title: string
  category: 'assigned' | 'review' | 'help'
  revision: string
  urgent: boolean
  escalated?: boolean
  read: boolean
  wakeAt?: string
  projectId?: string
  commitment?: string
  business?: string
}
export interface ReportNotice { project: string; selected: string; generated: string }
export interface InboxPage { realm?:string; user?:string; actions?:boolean; questions?:boolean; notices?: ReportNotice[]; items: InboxEntry[]; total: number; unread: number; next_cursor: string }

export function isInboxPage(value: unknown): value is InboxPage {
  if (!value || typeof value !== 'object') return false
  const page = value as Partial<InboxPage>
  return (page.actions===undefined || typeof page.actions==='boolean')
    && (page.questions===undefined || typeof page.questions==='boolean')
    && (page.notices===undefined || Array.isArray(page.notices) && page.notices.every(n=>n && typeof n.project==='string'
      && /^[A-Za-z0-9_.:-]{1,160}$/u.test(n.project) && /^(daily|weekly):\d{4}-\d{2}-\d{2}$/u.test(n.selected) && Number.isFinite(Date.parse(n.generated))))
    && Array.isArray(page.items) && Number.isSafeInteger(page.total) && page.total! >= 0 && Number.isSafeInteger(page.unread) && page.unread! >= 0 && page.unread! <= page.total!
    && typeof page.next_cursor === 'string' && page.items.every(item => item && typeof item.id === 'string' && item.id.length > 0 && typeof item.title === 'string'
      && ['assigned', 'review', 'help'].includes(item.category) && typeof item.revision === 'string' && item.revision.length > 0 && typeof item.read === 'boolean' && typeof item.urgent === 'boolean'
      && (item.wakeAt === undefined || Number.isFinite(Date.parse(item.wakeAt)))
      && (item.escalated === undefined || typeof item.escalated === 'boolean'))
}

export function focusInbox(items: InboxEntry[],now:Date) {
  const today=now.toISOString().slice(0,10)
  const unique=new Map(items.map(entry=>[entry.id,entry]))
  const later: InboxEntry[]=[], focus: InboxEntry[]=[], reviews: InboxEntry[]=[], other: InboxEntry[]=[]
  for (const entry of unique.values()) {
    if (entry.wakeAt && Date.parse(entry.wakeAt)>now.getTime()) later.push(entry)
    else if(entry.escalated || entry.urgent || (entry.commitment && entry.commitment<=today)) focus.push(entry)
    else if(entry.category==='review') reviews.push(entry)
    else other.push(entry)
  }
  focus.sort((a,b)=>Number(!!b.escalated)-Number(!!a.escalated) || (a.commitment || '9999').localeCompare(b.commitment || '9999'))
  const all = [...focus,...reviews,...other]
  return {all,focus,reviews:all.filter(item=>item.category==='review'),later}
}
