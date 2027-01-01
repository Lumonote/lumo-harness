import { promptContext, type PromptContext } from '../../../acp-engines/src/prompt-context.ts'
import { attachmentRefs, type ChatAttachment } from '../../../acp-engines/src/chat-attachments.ts'
import type { SessionModels } from '../../../acp-engines/src/session-models.ts'
export interface SessionView { capabilities?: { loadSession?: boolean }; id: string; engineId: string; state: string; cwd: string; realm: string; userId: string; projectId?: string; createdAt?: string; updatedAt?: string; historyIncomplete?: boolean; handoff?: {sessionId: string; summary: string; createdAt?: string}; archived?: boolean; pinned?: boolean; historyOnly?: boolean; storageError?: string; commands?: Array<{name: string; description: string; input?: {hint: string}}>; modes?: {currentModeId: string; availableModes: Array<{id: string; name: string; description?: string}>}; title?: string; modelId?: string; models?: SessionModels; room?: { id: string; name: string; roleId: string; roleName: string } }
// A detached engine has no live process, but the saved conversation can continue.
export function canWriteSession(session: SessionView) {
  if (session.archived || session.room || session.state === 'starting') return false
  if (session.state === 'detached') return session.capabilities?.loadSession !== false
  return !session.historyOnly && session.state !== 'closed'
}
export interface SessionIdentity { realm: string; userId: string; projectId?: string }
export interface AskView { id: string; title: string; detail?: string; status: string; options?: import('../../../../shared/seam-contracts/asks.ts').AskOption[]; source: { session_ref?: string } }
export type TranscriptItem =
  | ({ kind: 'text'; role: 'agent' | 'user' | 'thought'; text: string; attachments?: ChatAttachment[]; at?: string } & PromptContext)
  | { kind: 'tool'; toolCallId: string; title: string; status: string; input?: string; output?: string; locations?: Array<{path: string; line?: number}>; diffs?: Array<{path: string; oldText?: string; newText: string}>; exitCode?: number
    /** 引擎给的动作类型（read / edit / execute …）；没有就不填，界面按标题里的动词归类 */
    toolKind?: string; startedAt?: string; endedAt?: string }
  | { kind: 'plan'; entries: Array<{content: string; status: string; priority?: string}> }
  | { kind: 'notice'; text: string }
export const scopeKey = (identity: import('../../../acp-engines/src/session-scope.ts').SessionScope) => JSON.stringify([identity.realm, identity.userId, identity.projectId ?? null])
export const historyNotice = '历史聊天转写不完整，仅显示已保存的消息。'
export async function acpCall<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) } })
  const body = await res.json().catch(() => ({})) as T & { error?: string }
  if (!res.ok) throw Object.assign(new Error(body.error ?? `HTTP ${res.status}`), { status: res.status })
  return body
}
const toolFields = (event: Record<string, unknown>) => Object.fromEntries(['input', 'output', 'locations', 'diffs', 'exitCode'].filter(key => event[key] !== undefined).map(key => [key, event[key]]))
const eventAt = (event: Record<string, unknown>) => (typeof event.at === 'string' && event.at ? event.at : undefined)
const terminal = new Set(['completed', 'failed', 'cancelled'])
type Tool = Extract<TranscriptItem, { kind: 'tool' }>
export type HistoryEvent = { seq: number; event: Record<string, unknown> }

/** Pages may overlap the live tail after a reconnect. Prefer the live copy. */
export function mergeHistory(page: readonly HistoryEvent[], tail: readonly HistoryEvent[]): HistoryEvent[] {
  const events = new Map<number, HistoryEvent>()
  for (const entry of page) events.set(entry.seq, entry)
  for (const entry of tail) events.set(entry.seq, entry)
  return [...events.values()].sort((a, b) => a.seq - b.seq)
}

function updateTool(item: Tool, event: Record<string, unknown>): Tool {
  const at = eventAt(event), status = String(event.status ?? '')
  return { ...item, ...toolFields(event), status: String(event.status ?? item.status), ...(event.title ? { title: String(event.title) } : {}),
    ...(typeof event.kind === 'string' && event.kind ? { toolKind: event.kind } : {}), ...(at && terminal.has(status) ? { endedAt: at } : {}) }
}

function newItem(event: Record<string, unknown>): TranscriptItem | undefined {
  const at = eventAt(event)
  switch (event.type) {
    case 'session.notice': return { kind: 'notice', text: String(event.text ?? '') }
    case 'message.chunk': return { kind: 'text', role: event.role as 'agent' | 'user' | 'thought', text: String(event.text ?? ''),
      ...promptContext(event), ...(event.attachments ? { attachments: attachmentRefs(event.attachments) } : {}), ...(at ? { at } : {}) }
    case 'plan.updated':
    case 'plan': return { kind: 'plan', entries: Array.isArray(event.entries) ? event.entries as Array<{content: string; status: string; priority?: string}> : [] }
    case 'tool.call': return { ...toolFields(event), kind: 'tool', toolCallId: String(event.toolCallId), title: String(event.title ?? event.kind ?? '工具调用'), status: String(event.status ?? 'pending'),
      ...(typeof event.kind === 'string' && event.kind ? { toolKind: event.kind } : {}), ...(at ? { startedAt: at } : {}) }
    case 'turn.ended': return event.stopReason === 'end_turn' ? undefined : { kind: 'notice', text: `回合结束：${String(event.stopReason)}${event.error ? `（${String(event.error)}）` : ''}` }
    default: return undefined
  }
}

/** The replay buffer and tool index belong to a single restore. Streaming
 * updates still return immutable state for React and memoized message rows. */
function applyEvent(items: TranscriptItem[], event: Record<string, unknown>, tools?: Map<string, Tool[]>): TranscriptItem[] {
  if (event.type === 'tool.update') {
    if (!tools) return items.map(i => i.kind === 'tool' && i.toolCallId === event.toolCallId ? updateTool(i, event) : i)
    if (typeof event.toolCallId === 'string') {
      for (const item of tools.get(event.toolCallId) ?? []) Object.assign(item, updateTool(item, event))
    }
    return items
  }
  const last = items.at(-1)
  if (event.type === 'message.chunk' && last?.kind === 'text' && last.role === event.role && last.role !== 'user') {
    const next = tools ? items : items.slice()
    next[next.length - 1] = { ...last, text: last.text + String(event.text ?? '') }
    return next
  }
  const item = newItem(event)
  if (!item) return items
  if (item.kind === 'tool' && tools) {
    const calls = tools.get(item.toolCallId) ?? []
    calls.push(item)
    tools.set(item.toolCallId, calls)
  }
  const next = item.kind === 'plan' ? items.filter(i => i.kind !== 'plan') : tools ? items : items.slice()
  next.push(item)
  return next
}

export function reduceTranscript(items: TranscriptItem[], event: Record<string, unknown>): TranscriptItem[] {
  return applyEvent(items, event)
}

export function replayTranscript(history: readonly HistoryEvent[], incomplete = false): TranscriptItem[] {
  const tools = new Map<string, Tool[]>()
  let items: TranscriptItem[] = incomplete ? [{ kind: 'notice', text: historyNotice }] : []
  for (const { event } of history) items = applyEvent(items, event, tools)
  return items
}
