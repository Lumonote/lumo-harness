import { refreshConversationCatalog } from './conversation-events.ts'
import { readDraft, writeDraft } from './conversation-drafts.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { acpCall, scopeKey, type AskView, type SessionIdentity } from './acp-session-state.ts'
import type { RoomView, RoomSummary } from '../../../acp-engines/src/role-room-model.ts'
import type { RoomChange } from '../../../acp-engines/src/role-room-events.ts'
import type { EngineProbeView } from './acp-session-panel.tsx'
import { workflowSessions } from '../../../acp-engines/src/project-workflow-model.ts'
import { visiblePoll } from './visible-poll.ts'

const ROOT = '/lumo/api/acp'
type Snapshot = { identity: SessionIdentity; room: RoomView }
export const useRoleRooms = () => {
  const [rooms, setRooms] = useState<RoomSummary[]>([]), [room, setRoom] = useState<RoomView>()
  const [approvalError, setApprovalError] = useState('')
  const [readError, setReadError] = useState(''), [engineError, setEngineError] = useState('')
  const [loadingEngines, setLoadingEngines] = useState(true)
  const [engines, setEngines] = useState<EngineProbeView[]>([]), [asks, setAsks] = useState<AskView[]>([])
  const [identity, setIdentity] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false), [ready, setReady] = useState(false)
  const selected = useRef(''), scope = useRef(''), alive = useRef(false), epoch = useRef(0), writing = useRef(false), reading = useRef(false)
  const streamConnected = useRef(false), roomRef = useRef<RoomView | undefined>(undefined)
  roomRef.current = room
  const queuedRead = useRef(false)
  const live = useRef(false), lastRead = useRef(0)
  const clearIdentity = () => { ++epoch.current; scope.current = ''; selected.current = ''; live.current = false; setIdentity(''); setRoom(undefined); setRooms([]); setAsks([]); setApprovalError(''); setError(''); setReady(false) }
  const applyScope = (value: SessionIdentity) => {
    if (!value?.realm || !value.userId) throw new Error('角色协作身份无效')
    const key = scopeKey(value)
    if (scope.current === key) return
    clearIdentity(); scope.current = key; selected.current = readDraft(key, 'selectedRoom', ''); setIdentity(key)
  }
  const matchesScope = (value: SessionIdentity | undefined) => {
    if (value && scopeKey(value) === scope.current) return true
    clearIdentity(); setReadError('群组身份已变化，请重新连接工作台。')
    return false
  }
  const refresh = useCallback(async () => {
    if (reading.current) { queuedRead.current = true; return }
    reading.current = true
    let generation = epoch.current
    try {
      const list = await acpCall<{ rooms: RoomSummary[]; identity: SessionIdentity }>(`${ROOT}/rooms?includeArchived=true`)
      if (!alive.current || epoch.current !== generation) return
      if (!Array.isArray(list.rooms)) throw new Error('角色协作列表无效')
      applyScope(list.identity); generation = epoch.current; setRooms(list.rooms); setReady(true)
      if (!list.rooms.some(r => r.id === selected.current)) { selected.current = list.rooms.find(room => !room.archived)?.id ?? list.rooms[0]?.id ?? ''; setRoom(undefined); setAsks([]) }
      const id = selected.current, current = epoch.current
      if (!id) { setReadError(''); setApprovalError(''); setRoom(undefined); setAsks([]); return }
      const result = await acpCall<Snapshot>(`${ROOT}/rooms/${encodeURIComponent(id)}`)
      if (!alive.current || epoch.current !== current || selected.current !== id) return
      if (!matchesScope(result.identity)) return
      if (result.room?.id !== id || !Array.isArray(result.room.roles) || !Array.isArray(result.room.turns)) throw new Error('群组详情无效')
      setReadError('')
      if (roomRef.current?.id === id && (roomRef.current.revision ?? 0) > (result.room.revision ?? 0)) return
      setRoom(previous => previous?.revision !== undefined && previous.id === result.room.id && previous.revision > (result.room.revision ?? 0) ? previous : result.room); live.current = result.room.busy
      const pending = await acpCall<{ asks: AskView[]; warnings?: string[] }>(`${ROOT}/asks?status=pending`)
      if (!alive.current || epoch.current !== current || selected.current !== id) return
      const sessions = new Set([...result.room.roles.map(r => r.sessionId).filter(Boolean), ...(result.room.workflows ?? []).flatMap(workflowSessions)])
      setAsks(pending.asks.filter(a => sessions.has(a.source.session_ref))); setApprovalError(pending.warnings?.join('；') ?? '')
    } catch (e) {
      if (alive.current && epoch.current === generation) {
        if ([401, 403].includes((e as { status?: number }).status ?? 0)) clearIdentity()
        setReadError(e instanceof Error ? e.message : String(e))
      }
    } finally { reading.current = false; lastRead.current = Date.now(); if (queuedRead.current && alive.current) { queuedRead.current = false; void refresh() } }
  }, [])
  const engineRequest = useRef<AbortController | undefined>(undefined)
  const refreshEngines = useCallback(async () => {
    engineRequest.current?.abort()
    const controller = new AbortController()
    engineRequest.current = controller; setLoadingEngines(true); setEngineError('')
    try {
      const result = await acpCall<{ engines: EngineProbeView[] }>(`${ROOT}/engines`, { signal: controller.signal })
      if (controller.signal.aborted) return
      if (!Array.isArray(result.engines)) throw new Error('开发工具目录无效')
      setEngines(result.engines); setEngineError('')
    } catch (e) { if (!controller.signal.aborted) setEngineError(e instanceof Error ? e.message : String(e)) }
    finally { if (!controller.signal.aborted) setLoadingEngines(false) }
  }, [])
  useEffect(() => {
    alive.current = true
    void refreshEngines()
    const stop = visiblePoll(async () => {
      if (!lastRead.current || Date.now() - lastRead.current >= (streamConnected.current ? 30_000 : live.current ? 3000 : 30_000)) await refresh()
    }, 1500)
    const focus = () => { if (!document.hidden) { void refresh(); void refreshEngines() } }
    window.addEventListener('focus', focus)
    return () => { alive.current = false; ++epoch.current; engineRequest.current?.abort(); stop(); window.removeEventListener('focus', focus) }
  }, [refresh, refreshEngines])
  useEffect(() => {
    const id = room?.id
    if (!id || typeof EventSource === 'undefined') return
    const events = new EventSource(`${ROOT}/rooms/${encodeURIComponent(id)}/events?after=${room?.revision ?? 0}`)
    events.onopen = () => { streamConnected.current = true }
    events.onerror = () => { streamConnected.current = false }
    events.addEventListener('room.snapshot', (raw: MessageEvent) => {
      try { const result = JSON.parse(raw.data) as Snapshot; if (selected.current === id && scopeKey(result.identity) === scope.current && result.room.id === id) { setRoom(previous => previous?.id === id && (previous.revision ?? 0) > (result.room.revision ?? 0) ? previous : result.room); live.current = result.room.busy } } catch { void refresh() }
    })
    events.addEventListener('room.changed', (raw: MessageEvent) => {
      try {
        const payload = JSON.parse(raw.data)
        const change = (payload.change ?? payload) as RoomChange & { revision: number }
        if (payload.identity && scopeKey(payload.identity) !== scope.current) return
        if (change.id !== id || selected.current !== id || (roomRef.current?.revision ?? -1) >= change.revision) return
        setRoom(previous => previous?.id !== id || (previous.revision ?? -1) >= change.revision ? previous : { ...previous, revision: change.revision, busy: change.busy, ...(change.archived !== undefined ? {archived: change.archived} : {}), ...(change.pinned !== undefined ? {pinned: change.pinned} : {}), ...(change.name ? {name: change.name} : {}), ...(change.updatedAt ? {updatedAt: change.updatedAt} : {}), ...(change.error ? {error: change.error} : {}), ...(change.sessionStates ? {sessionStates: change.sessionStates} : {}), ...(change.sessionModels ? {sessionModels: change.sessionModels} : {}),
          ...(change.workflows ? { workflows: change.workflows } : {}),
          roles: change.roleSessions ? previous.roles.map(role => {
            const sessionId = change.roleSessions[role.id]
            if (sessionId === undefined) return role
            const { sessionId: _previous, ...profile } = role
            return sessionId === null ? profile : { ...profile, sessionId }
          }) : previous.roles,
          turns: change.turn ? previous.turns.some(turn => turn.id === change.turn!.id) ? previous.turns.map(turn => turn.id === change.turn!.id ? change.turn! : turn) : [...previous.turns, change.turn] : previous.turns })
        live.current = change.busy
        if (change.refresh || !change.busy) void refresh()
      } catch { void refresh() }
    })
    return () => { streamConnected.current = false; events.close() }
  }, [room?.id, identity, refresh])
  useEffect(() => {
    if (!room?.id || !room.busy) return
    const id = room.id
    const controller = new AbortController()
    const stop = visiblePoll(async () => {
      if (reading.current) return // The full snapshot already includes asks.
      const current = epoch.current
      const result = await acpCall<{asks: AskView[]; warnings?: string[]}>(`${ROOT}/asks?status=pending`, {signal: controller.signal})
      if (controller.signal.aborted || selected.current !== id || !alive.current || epoch.current !== current) return
      const sessions = new Set([...(roomRef.current?.roles.map(role => role.sessionId) ?? []), ...(roomRef.current?.workflows ?? []).flatMap(workflowSessions)])
      setAsks(result.asks.filter(ask => sessions.has(ask.source.session_ref))); setApprovalError(result.warnings?.join('；') ?? '')
    }, 5000)
    return () => { controller.abort(); stop() }
  }, [room?.id, room?.busy, identity])
  const select = useCallback((id: string) => {
    if (selected.current === id && roomRef.current?.id === id) return
    ++epoch.current; selected.current = id; writeDraft(scope.current, 'selectedRoom', id); live.current = true
    setRoom(undefined); setAsks([]); setApprovalError(''); setReadError(''); setError(''); void refresh()
  }, [refresh])
  const mutate = async (path: string, body: unknown = {}): Promise<boolean> => {
    if (writing.current || !ready) return false
    writing.current = true; setBusy(true); setError(''); const current = epoch.current
    try {
      const result = await acpCall<Partial<Snapshot>>(`${ROOT}${path}`, { method: 'POST', body: JSON.stringify(body) })
      if (!alive.current || epoch.current !== current) return false
      if (result.identity && !matchesScope(result.identity)) return false
      ++epoch.current
      if (result.room?.id) {
        const incoming = result.room, previous = roomRef.current
        const next = previous?.id === incoming.id && (previous.revision ?? 0) > (incoming.revision ?? 0) ? previous : incoming
        selected.current = next.id; writeDraft(scope.current, 'selectedRoom', next.id)
        setRoom(previous => previous?.id === next.id && (previous.revision ?? 0) > (next.revision ?? 0) ? previous : next); live.current = next.busy
        setRooms(previous => [...previous.filter(r => r.id !== next.id), { id: next.id, name: next.name, cwd: next.cwd, busy: next.busy, ...(next.appearance ? { appearance: next.appearance } : {}), engineIds: next.roles.map(role => role.engineId), preview: next.turns.at(-1)?.text.slice(0, 120) ?? '', updatedAt: next.updatedAt ?? next.turns.at(-1)?.createdAt ?? next.createdAt, ...(next.archived !== undefined ? {archived: next.archived} : {}), ...(next.pinned !== undefined ? {pinned: next.pinned} : {}), ...(next.revision !== undefined ? {revision: next.revision} : {}) }])
      } else if (path.endsWith('/delete')) { const id = selected.current; selected.current = ''; setRoom(undefined); setRooms(previous => previous.filter(r => r.id !== id)) }
      setAsks([]); refreshConversationCatalog(); void refresh(); return true
    } catch (e) { if (alive.current && epoch.current === current) {
      const message = e instanceof Error ? e.message : String(e)
      if ([401, 403].includes((e as { status?: number }).status ?? 0)) { clearIdentity(); setReadError(message) }
      else setError(`${message}。可刷新核对状态；重试同一消息会复用原请求。`)
    } return false }
    finally { writing.current = false; if (alive.current) setBusy(false) }
  }
  const engineNotice = loadingEngines ? '正在读取开发工具目录…' : engineError ? '' : '暂无开发工具。'
  return { rooms, room, engines, engineNotice, asks, identity, error: error || readError || approvalError || engineError, readError, busy, ready, refresh, refreshEngines, select, mutate }
}
