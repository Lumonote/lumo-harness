import { canWriteSession } from './acp-session-state.ts'
import { useWorkspaceTerminals } from './inline-terminal-workspace.tsx'
import { api } from './api.ts'
import { selectCatalogConversation } from './conversation-events.ts'
import { ChatButton } from './chat-button.tsx'
import { useConversationSearch } from './use-conversation-search.ts'
import { useConversationDraft } from './conversation-drafts.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Notice } from './surface-shell.tsx'
import { useRoleRooms } from './use-role-rooms.ts'
import { RoleRoomCreate } from './role-room-create.tsx'
import { RoleRoomConversation } from './role-room-conversation.tsx'
import { AgentDirectory } from './agent-directory.tsx'
import { DevelopmentTools, type AgentSeed } from './development-tools.tsx'
import { AcpSessionPanel } from './acp-session-panel.tsx'
import { RoomLogo } from './room-appearance.tsx'
import type { AgentProfile } from '../../../acp-engines/src/agent-directory.ts'
import { AGENT_ROOM_EVENT, takeAgentRoom, AGENT_SESSION_EVENT, takeAgentSession } from './agent-navigation.ts'
import { AgentChatHistory, useAgentSessionHistory } from './agent-chat-history.tsx'
import { RoomDirectory } from './room-directory.tsx'
import { AddIcon, BackIcon, MembersIcon, RefreshIcon, SettingsIcon } from './chat-icons.tsx'
import { EnvironmentEntry } from './environment-panel.tsx'
import './role-room.css'
import './agent-workbench.css'
import './agent-chat.css'
import './workbench-pages.css'

type Area = 'directory' | 'groups' | 'contacts' | 'tools' | 'sessions'
export const RoleRoomSurface = ({ onClose, initialArea = 'groups', embedded = false }: { onClose(): void; initialArea?: Area; embedded?: boolean }) => {
  const state = useRoleRooms()
  // The first identity replaces the keyed workbench. Don't accept a toolbar
  // selection on the temporary, unscoped instance and immediately lose it.
  if (embedded && !state.ready && !state.readError) return <p role="status" className="lumo-muted">正在读取工作台…</p>
  return <AgentWorkbench key={state.identity} state={state} onClose={onClose} initialArea={initialArea} embedded={embedded} />
}
const AgentWorkbench = ({ state, onClose, initialArea, embedded }: { embedded: boolean; state: ReturnType<typeof useRoleRooms>; onClose(): void; initialArea: Area }) => {
  const main = useRef<HTMLElement>(null)
  const projectRequest = useRef<{ signature: string; id: string } | undefined>(undefined)
  const [creating, setCreating] = useState(false), [area, setArea] = useConversationDraft<Area>(`${state.identity}:workspace`, 'area', initialArea)
  const previousChat = useRef<'groups' | 'sessions'>('groups')
  if (area === 'sessions' || (area === 'groups' && !creating)) previousChat.current = area
  useEffect(() => { if (main.current) main.current.scrollTop = 0 }, [area, creating])
  const [seed, setSeed] = useState<AgentSeed>(), [members, setMembers] = useState<AgentProfile[]>()
  const [newOpen, setNewOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false), [query, setQuery] = useState('')
  const history = useAgentSessionHistory(state.identity, !embedded && area !== 'sessions')
  const search = useConversationSearch(query, state.identity)
  const [requestedSession, setRequestedSession] = useConversationDraft<string | undefined>(`${state.identity}:workspace`, 'session', undefined), [selectedSession, setSelectedSession] = useState('')
  const selectSession = useCallback((id: string) => { setSelectedSession(id); if (id && id !== requestedSession) setRequestedSession(id) }, [requestedSession, setRequestedSession])
  const chat = area === 'sessions' ? history.sessions.find(s => s.id === selectedSession) : undefined
  const room = area === 'groups' && !creating ? state.room : undefined
  const terminal = useWorkspaceTerminals(
    chat && canWriteSession(chat) ? { cwd: chat.cwd, engineIds: [chat.engineId] }
      : room && !room.archived ? { cwd: room.cwd, engineIds: room.roles.map(role => role.engineId) } : undefined,
  )
  const [sessionOpenVersion, setSessionOpenVersion] = useState(0)
  const [sessionSeed, setSessionSeed] = useState<{ engineId: string; cwd: string; modelId?: string | undefined }>()
  useEffect(() => {
    if (!state.ready) return
    const navigate = () => { const id = takeAgentRoom(state.identity); if (id) { terminal.hide?.(); setArea('groups'); setCreating(false); setHistoryOpen(false); state.select(id) } }
    navigate(); window.addEventListener(AGENT_ROOM_EVENT, navigate)
    return () => window.removeEventListener(AGENT_ROOM_EVENT, navigate)
  }, [state.ready, state.identity, state.select, terminal.hide])
  const switchProject = async (cwd: string) => {
    if (!state.room) return false
    const signature = JSON.stringify([state.identity, state.room.id, cwd])
    if (projectRequest.current?.signature !== signature) projectRequest.current = { signature, id: crypto.randomUUID() }
    const ok = await state.mutate('/rooms', { ...state.room, id: projectRequest.current.id, cwd, roles: state.room.roles.map(({ sessionId: _session, ...role }) => role) })
    if (ok) projectRequest.current = undefined
    return ok
  }
  useEffect(() => {
    if (!state.ready) return
    const navigate = () => { const id = takeAgentSession(state.identity); if (id !== undefined) { terminal.hide?.(); setSessionOpenVersion(n => n + 1); setRequestedSession(id || undefined); setSelectedSession(id); setArea('sessions') } }
    navigate(); window.addEventListener(AGENT_SESSION_EVENT, navigate)
    return () => window.removeEventListener(AGENT_SESSION_EVENT, navigate)
  }, [state.ready, state.identity, terminal.hide])
  useEffect(() => { if (embedded) selectCatalogConversation(state.identity, area === 'groups' && !creating && state.room ? `room:${state.room.id}` : area === 'sessions' ? `session:${selectedSession}` : '') }, [embedded, state.identity, state.room?.id, area, creating, selectedSession])
  const base = state.room ? `/rooms/${encodeURIComponent(state.room.id)}` : ''
  const go = (id: Area) => { terminal.hide?.(); setArea(id); setSeed(undefined); setHistoryOpen(false) }
  const newGroup = () => { if (!creating) setMembers(undefined); setCreating(true); go('groups') }
  const openRoom = (id: string) => { go('groups'); setCreating(false); state.select(id) }
  const openSession = (id: string) => { if (area === 'sessions' && selectedSession === id) { go('sessions'); return } setSessionOpenVersion(n => n + 1); setRequestedSession(id); setSelectedSession(id); go('sessions') }
  return <div className="lumo-role-page lumo-chat-workspace" data-history-open={historyOpen}>
    {embedded ? <nav className="lumo-native-agent-toolbar" aria-label="对话与群组">
      <ChatButton type="button" variant="ghost" aria-current={area === 'sessions' && !selectedSession ? 'page' : undefined} onClick={() => { setRequestedSession(undefined); setSessionSeed(undefined); setSelectedSession(''); setSessionOpenVersion(n => n + 1); go('sessions') }}><AddIcon size={15} />新建对话</ChatButton>
      <ChatButton type="button" variant="ghost" aria-current={area === 'directory' || (area === 'groups' && !creating) ? 'page' : undefined} onClick={() => go('directory')}><MembersIcon size={15} />群组</ChatButton>
      <ChatButton type="button" variant="ghost" aria-current={creating && area === 'groups' ? 'page' : undefined} onClick={newGroup}>新建群组</ChatButton>
      <ChatButton type="button" variant="ghost" aria-current={area === 'contacts' ? 'page' : undefined} onClick={() => go('contacts')}>Agent 通讯录</ChatButton>
      <ChatButton type="button" variant="ghost" aria-current={area === 'tools' ? 'page' : undefined} onClick={() => go('tools')}><SettingsIcon size={15} />工具与模型</ChatButton>
      {terminal.toggle}
    </nav> : null}
    {!embedded ? <><div className="lumo-chat-mobile-bar"><button type="button" aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}>{historyOpen ? '收起记录' : '会话记录'}</button>{historyOpen || !terminal.toggle ? <span>Agent 对话</span> : terminal.toggle}<button type="button" onClick={onClose}>返回</button></div>
    <aside className="lumo-chat-sidebar" aria-label="会话导航">
      <div className="lumo-chat-sidebar-heading"><strong>Agent 对话</strong><button type="button" onClick={onClose} aria-label="返回主界面">←</button></div>
      {terminal.toggle}
      <button className="lumo-chat-new" type="button" disabled={!state.ready || state.busy} aria-expanded={newOpen} onClick={() => setNewOpen(!newOpen)}>新建对话</button>{newOpen ? <div className="lumo-chat-nav" role="group" aria-label="新建对话类型"><button type="button" onClick={() => { setNewOpen(false); setRequestedSession(undefined); setSessionSeed(undefined); setSelectedSession(''); setSessionOpenVersion(n => n + 1); go('sessions') }}>独立会话</button><button type="button" onClick={() => { setNewOpen(false); newGroup() }}>Bot / Agent 协作群组</button></div> : null}
      <nav className="lumo-chat-nav" aria-label="Agent 工作台">{([['groups', '会话与群组'], ['sessions', '独立会话'], ['contacts', 'Agent 通讯录'], ['tools', '开发工具与模型']] as const).map(([id, label]) => <button key={id} type="button" aria-current={area === id || id === 'groups' && area === 'directory' ? 'page' : undefined} onClick={() => go(id === 'groups' && state.rooms.length ? 'directory' : id)}>{label}</button>)}</nav>
      <div className="lumo-chat-history-search"><input type="search" aria-label="搜索会话记录" placeholder="搜索项目或对话" value={query} onChange={e => setQuery(e.target.value)} /><button type="button" className="lumo-chat-icon-button" aria-label="刷新协作状态" title="刷新对话记录" onClick={() => { void state.refresh(); void history.refresh() }}><RefreshIcon size={15} /></button></div>
      <AgentChatHistory rooms={search.result?.rooms ?? state.rooms} sessions={search.result?.sessions ?? history.sessions} query={query} searched={!!search.result} selected={area === 'groups' && !creating && state.room ? `room:${state.room.id}` : area === 'sessions' ? `session:${selectedSession}` : ''} disabled={state.busy} openRoom={openRoom} openSession={openSession} />
      {search.loading ? <small role="status">正在搜索聊天内容…</small> : null}
      {search.error ? <small role="status">{search.error}</small> : null}
      {history.error ? <small role="status">{history.error}</small> : null}
      <div className="lumo-chat-sidebar-bottom"><EnvironmentEntry /></div>
    </aside></> : null}
    {terminal.panel}
    <main hidden={terminal.active} ref={main} className={`lumo-chat-main ${area === 'groups' && !creating && state.room || area === 'sessions' ? 'is-chat' : 'is-settings'}`}>
      {state.error && (area !== 'sessions' || !state.ready) ? <Notice error>{state.error}
        {state.readError ? <ChatButton type="button" variant="ghost" onClick={() => void state.refresh()}><RefreshIcon size={14} />重新连接</ChatButton> : null}
      </Notice> : null}
      {!state.ready && !state.readError && area !== 'groups' ? <p role="status">正在读取工作台…</p> : null}
      {area !== 'sessions' && (area !== 'groups' || creating) ? <ChatButton type="button" className="lumo-workbench-back" variant="ghost" onClick={() => {
        if (creating && area !== 'groups') go('groups')
        else { setCreating(false); go(previousChat.current) }
      }}><BackIcon size={14} />{creating && area !== 'groups' ? '返回建群' : '返回对话'}</ChatButton> : null}
      {area === 'directory' && state.ready ? <RoomDirectory rooms={state.rooms} selected={state.room?.id} openRoom={openRoom} create={newGroup} /> : null}
      {area === 'tools' && state.ready ? <DevelopmentTools key={state.identity} identity={state.identity} engines={state.engines} engineNotice={state.engineNotice} refresh={state.refreshEngines} createAgent={value => { setSeed(value); setArea('contacts') }} openSession={(engineId, cwd, modelId) => { setRequestedSession(undefined); setSessionSeed({ engineId, cwd, modelId }); go('sessions') }} /> : null}
      {area === 'contacts' && state.ready ? <AgentDirectory key={`${state.identity}:${seed?.engineId ?? ''}:${seed?.modelId ?? ''}`} identity={state.identity} room={state.room} engines={state.engines} seed={seed} tools={() => go('tools')} group={agents => { setMembers(agents); setCreating(true); go('groups') }} /> : null}
      {area === 'sessions' && state.ready ? <AcpSessionPanel key={`${state.identity}:${sessionOpenVersion}:${sessionSeed?.engineId ?? ''}:${sessionSeed?.cwd ?? ''}:${sessionSeed?.modelId ?? ''}`} workspace hideHistory onSessions={history.update} onSelection={selectSession} initialSessionId={requestedSession} identityKey={state.identity} initialEngineId={sessionSeed?.engineId} initialModelId={sessionSeed?.modelId} defaultCwd={sessionSeed?.cwd ?? ''} /> : null}
      {creating && state.ready ? <div hidden={area !== 'groups'} className="lumo-creation-page"><RoleRoomCreate key={`${state.identity}:${members?.map(a => a.id).join(',') ?? 'new'}`} identity={state.identity} initialAgents={members} refreshEngines={state.refreshEngines} manageTools={() => go('tools')} recentProjects={state.rooms.map(r => r.cwd)} engines={state.engines} engineNotice={state.engineNotice} busy={state.busy} create={async config => { const ok = await state.mutate('/rooms', config); if (ok) { setCreating(false); setMembers(undefined) } return ok }} /></div> : null}
      {area === 'groups' && !creating ? state.room ? <RoleRoomConversation reviewRequest={api} key={`${state.identity}:${state.room.id}`} room={state.room} recentProjects={state.rooms.map(r => r.cwd)} switchProject={switchProject} asks={state.asks} busy={state.busy}
          metadata={value => state.mutate(`${base}/metadata`, value)} continueTopic={value => state.mutate(`${base}/continue`, value)}
          workflowAction={value => state.mutate(`${base}/workflow`, value)}
          engines={state.engines} configureRole={value => state.mutate(`${base}/configuration`, value)} reorder={value => state.mutate(`${base}/order`, value)}
          send={input => state.mutate(`${base}/turns`, input)} action={name => state.mutate(`${base}/${name}`)} connectRole={roleId => state.mutate(`${base}/connect`, { roleId })} setModel={(roleId, modelId) => state.mutate(`${base}/model`, { roleId, modelId })} setAppearance={value => state.mutate(`${base}/appearance`, value)} answer={(id, value) => state.mutate(`/asks/${encodeURIComponent(id)}/answer`, { value })} />
        : state.ready && !state.rooms.length ? <div className="lumo-chat-empty"><RoomLogo /><h2>你的 Agent 对话空间</h2><p>让不同角色、不同 AI 工具在同一条记录里协作。</p><button type="button" onClick={newGroup}>创建第一个群组</button><button type="button" onClick={() => go('sessions')}>开始独立对话</button></div>
        : !state.readError ? <p role="status">正在读取协作房间…</p> : null : null}
    </main>
  </div>
}
