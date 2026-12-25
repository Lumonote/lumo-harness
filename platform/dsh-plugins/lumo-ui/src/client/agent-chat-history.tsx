import type { NativeHistoryEntry } from './conversation-host.ts'
import { ConversationHistoryMenu } from './conversation-history-menu.tsx'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { historyBlocks } from './history-blocks.tsx'
import { relativeTime } from '@deepseek-ai/dsh-client-ui-primitives'
import { visiblePoll } from './visible-poll.ts'
import { acpCall, scopeKey, type SessionIdentity, type SessionView } from './acp-session-state.ts'
import { AddIcon, ArchiveIcon, FolderIcon, NextIcon, PinnedIcon, UnarchiveIcon } from './chat-icons.tsx'
import { ChatButton } from './chat-button.tsx'
import './agent-chat-history.css'
import { EngineLogo } from './engine-logo.tsx'
import { RoomLogo } from './room-appearance.tsx'
import type { RoomSummary } from '../../../acp-engines/src/role-room-model.ts'

export function useAgentSessionHistory(identity: string, active = true) {
  const [sessions, setSessions] = useState<SessionView[]>([]), [error, setError] = useState('')
  const version = useRef(0)
  const update = useCallback((entries: SessionView[]) => {
    ++version.current; setSessions(entries.filter(s => scopeKey(s) === identity)); setError('')
  }, [identity])
  const refresh = useCallback(async () => {
    if (!identity) return
    const current = ++version.current
    try {
      const result = await acpCall<{ sessions: SessionView[]; identity: SessionIdentity }>('/lumo/api/acp/sessions')
      if (current !== version.current) return
      if (!Array.isArray(result.sessions) || !result.identity) throw new Error('会话记录暂时不可用')
      if (scopeKey(result.identity) !== identity) { setSessions([]); return }
      setSessions(result.sessions.filter(s => scopeKey(s) === identity)); setError('')
    } catch (e) { if (current === version.current) {
      if ([401, 403].includes((e as { status?: number }).status ?? 0)) setSessions([])
      setError(e instanceof Error ? e.message : '会话记录暂时不可用')
      return false
    } }
  }, [identity])
  useEffect(() => { setSessions([]); setError('') }, [identity])
  useEffect(() => {
    if (!active) return
    const stop = visiblePoll(refresh, 15_000, ['focus'])
    return () => { ++version.current; stop() }
  }, [refresh, active])
  return { sessions, update, refresh, error }
}

export type HistoryEntry = { id: string; kind: 'room' | 'session' | 'native'; name: string; cwd: string; updatedAt: string; detail: string; room?: RoomSummary; session?: SessionView; native?: NativeHistoryEntry }
const projectName = (cwd: string) => cwd.split(/[\\/]/u).filter(Boolean).at(-1) || cwd
const directoryKey = (cwd: string) => cwd.replace(/[\\/]+$/u, '') || (cwd ? '/' : '')
const timestamp = (value: number) => Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? new Date(value).toISOString() : ''
const timeUnits = { minutes: '分钟', hours: '小时', days: '天', months: '个月', years: '年' }
const noNativeHistory: NativeHistoryEntry[] = []
function RecentTime({ at, now }: { at: string; now: number }) {
  const epoch = Date.parse(at)
  if (!Number.isFinite(epoch)) return <small>时间未知</small>
  const time = relativeTime(epoch, now)
  return <small><time dateTime={at} title={new Date(epoch).toLocaleString('zh-CN', { hour12: false })}>{time.unit === 'now' ? '刚刚' : `${time.n} ${timeUnits[time.unit]}前`}</time></small>
}

export function AgentChatHistory({ rooms, sessions, query, selected, disabled, searched = false, openRoom, openSession, native = noNativeHistory, openNative, manage, projects: knownProjects = [], openProject }: {
  rooms: RoomSummary[]; sessions: SessionView[]; query: string; selected: string; disabled: boolean; searched?: boolean
  openRoom(id: string): void; openSession(id: string): void; native?: NativeHistoryEntry[]; openNative?(id: string): void
  manage?(entry: HistoryEntry, change: {title?: string; archived?: boolean; pinned?: boolean}): Promise<void>
  projects?: readonly { workspaceId: string; path: string; title?: string }[]; openProject?(workspaceId: string): void
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const [searchFolds, setSearchFolds] = useState<{ query: string; paths: Set<string> }>()
  const [archived, showArchived] = useState(false)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const tick = () => { if (!document.hidden) setNow(Date.now()) }, timer = setInterval(tick, 60_000)
    window.addEventListener('focus', tick)
    return () => { clearInterval(timer); window.removeEventListener('focus', tick) }
  }, [])
  const entries = useMemo((): HistoryEntry[] => [
    ...native.map(entry => ({ id: entry.id, kind: 'native' as const, name: entry.title || entry.displayTitle, cwd: entry.cwd ?? '', updatedAt: timestamp(entry.updatedAt), detail: entry.running ? '正在回复…' : 'Lumo', native: entry })),
    ...rooms.map(room => ({ id: room.id, kind: 'room' as const, name: room.name, cwd: room.cwd, updatedAt: room.updatedAt ?? '', detail: room.busy ? '正在回复…' : room.preview || '群组对话', room })),
    // A new group member receives its room binding after engine initialization.
    // Keep provisional sessions out of the directory until that binding is known.
    ...sessions.filter(session => !session.room && session.state !== 'starting').map(session => ({ id: session.id, kind: 'session' as const, name: session.title || session.engineId, cwd: session.cwd, updatedAt: session.updatedAt ?? session.createdAt ?? '', detail: session.state === 'running' ? '正在回复…' : session.state === 'detached' ? '可恢复' : session.engineId, session })),
  ].sort((a: HistoryEntry, b: HistoryEntry) => Number(!!(b.room?.pinned ?? b.session?.pinned ?? b.native?.pinned)) - Number(!!(a.room?.pinned ?? a.session?.pinned ?? a.native?.pinned)) || b.updatedAt.localeCompare(a.updatedAt) || a.name.localeCompare(b.name)), [native, rooms, sessions])
  const needle = query.trim().toLowerCase()
  const folded = !needle ? collapsed : searchFolds?.query === needle ? searchFolds.paths : undefined
  const visible = entries.filter(entry => !!(entry.room?.archived ?? entry.session?.archived ?? entry.native?.archived) === archived && (entry.kind === 'native' || searched || `${entry.name} ${entry.cwd} ${entry.detail}`.toLowerCase().includes(needle)))
  const projects = new Map<string, HistoryEntry[]>()
  const directories = new Map(knownProjects.map(item => [directoryKey(item.path), item]))
  if (!archived) for (const project of knownProjects) if (!needle || `${project.path} ${project.title ?? ''}`.toLowerCase().includes(needle)) projects.set(directoryKey(project.path), [])
  for (const entry of visible) {
    const key = directoryKey(entry.cwd), list = projects.get(key) ?? []
    list.push(entry); projects.set(key, list)
  }
  const groups = Array.from(projects, ([cwd, project]) => {
    const current = selected ? project.findIndex(item => selected === `${item.kind}:${item.id}`) : -1
    return { cwd, project, current, expanded: !folded?.has(cwd) }
  })
  const virtual = visible.length + groups.length > 240
  const activeIndex = groups.findIndex(group => group.current >= 0)
  const active = groups[activeIndex]
  const sections = useRef<HTMLDivElement>(null)
  const selectedRow = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const scroller = sections.current?.closest('.lumo-conversation-catalog') ?? sections.current
    if (scroller) scroller.scrollTop = 0
  }, [needle, archived])
  useLayoutEffect(() => {
    if (!needle && active?.expanded) selectedRow.current?.scrollIntoView?.({ block: 'nearest' })
  }, [selected, needle, active?.expanded])
  const row = (entry: HistoryEntry, recent: boolean) => <div className="lumo-history-row" key={`${entry.kind}:${entry.id}`}><button type="button" key={`${entry.kind}:${entry.id}`} className="lumo-chat-history-entry"
    ref={!recent && selected === `${entry.kind}:${entry.id}` ? selectedRow : undefined}
    aria-label={`打开${entry.kind === 'room' ? '群组' : '对话'} ${entry.name}`} aria-current={selected === `${entry.kind}:${entry.id}` ? 'page' : undefined}
    disabled={disabled || entry.session?.state === 'starting'} title={recent ? entry.name : `${entry.name}\n${entry.cwd}\n${entry.detail}`}
    onClick={() => entry.kind === 'room' ? openRoom(entry.id) : entry.kind === 'native' ? openNative?.(entry.id) : openSession(entry.id)}>
    {entry.room ? <RoomLogo appearance={entry.room.appearance} engines={entry.room.engineIds ?? []} /> : <EngineLogo engineId={entry.session?.engineId ?? 'deepseek'} small />}
    <span className="lumo-history-copy"><b>{entry.name}</b>{recent ? <RecentTime at={entry.updatedAt} now={now} /> :
      entry.native?.running || entry.session?.state === 'running' || entry.room?.busy || entry.session?.state === 'detached' ? <small>{entry.detail}</small> : null}</span>
    {(entry.room ?? entry.session ?? entry.native)?.pinned ? <PinnedIcon size={12} /> : null}
  </button>{manage ? <ConversationHistoryMenu entry={entry} disabled={disabled || !!entry.native?.running || entry.session?.state === 'running' || !!entry.room?.busy} manage={manage} /> : null}</div>
  const projectRow = ({ cwd, project, current, expanded }: typeof groups[number]) => {
    const directory = directories.get(cwd)
    const name = directory?.title || projectName(cwd) || '未分配项目'
    const start = directory && openProject && !archived ? () => openProject(directory.workspaceId) : undefined
    const toggle = () => {
      const next = new Set(folded)
      if (next.has(cwd)) next.delete(cwd)
      else next.add(cwd)
      if (needle) setSearchFolds({ query: needle, paths: next })
      else setCollapsed(next)
    }
    const createLabel = `在 ${name} 开始对话`
    return <div className="lumo-chat-project-group" key={cwd} data-current={current >= 0}>
      <div className="lumo-project-line">
        <button type="button" className="lumo-chat-project-heading" aria-label={`项目 ${cwd}`} title={project.length ? cwd : createLabel}
          disabled={!project.length && !start} aria-expanded={project.length ? expanded : undefined} onClick={project.length ? toggle : start}>
          <FolderIcon size={15} /><span>{name}</span>
          {project.length ? <><small>{project.length}</small><NextIcon size={12} /></> : start ? <AddIcon size={15} /> : null}
        </button>
        {start && project.length ? <ChatButton className="lumo-project-start" variant="ghost" type="button" title={createLabel}
          aria-label={createLabel} onClick={start}><AddIcon size={15} /></ChatButton> : null}
      </div>
      {expanded && project.length ? <nav className="lumo-chat-history" aria-label={`${cwd} 的对话`}>
        {historyBlocks(project, entry => row(entry, false), { virtual, selected: current, first: cwd === groups[0]?.cwd })}
      </nav> : null}
    </div>
  }
  return <div className="lumo-chat-history-sections" ref={sections}>
    <section aria-label="项目"><div className="lumo-chat-history-heading"><small>项目</small>
      <ChatButton className="lumo-history-archive" variant="ghost" type="button" aria-pressed={archived} onClick={() => showArchived(!archived)}>
        {archived ? <UnarchiveIcon size={13} /> : <ArchiveIcon size={13} />}{archived ? '返回活跃对话' : '已归档对话'}
      </ChatButton>
    </div>
      {historyBlocks(groups, projectRow, { virtual, selected: activeIndex, first: true,
        children: group => group.expanded ? group.project.length : 0 })}
      {!projects.size ? <p className="lumo-muted">{needle ? '没有匹配的项目' : '开始对话后，项目会显示在这里'}</p> : null}
    </section>
    <section aria-label="最近对话"><div className="lumo-chat-history-heading"><small>最近对话</small></div>
      <nav className="lumo-chat-history" aria-label="最近对话记录">{visible.slice(0, 20).map(entry => row(entry, true))}</nav>
      {!visible.length ? <p className="lumo-muted">{needle ? '没有匹配的对话' : '暂无对话'}</p> : null}
    </section>
  </div>
}
