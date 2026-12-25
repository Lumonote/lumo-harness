/**
 * 群组对话里的工具调用摘要。
 *
 * 房间记录要长期落盘，所以这里只保留能渲染成一行的事实：动作、路径、增删行数、退出码、
 * 结果摘要和起止时间。大段输入输出与差异不落房间，需要看细节时进「成员会话」查看。
 */
export interface RoomTool {
  id: string
  title: string
  kind?: string
  status: string
  /** 工具触达的第一个文件路径（优先取 diff，其次取 locations） */
  path?: string
  added?: number
  removed?: number
  exitCode?: number
  /** 从工具输出里摘出的结果摘要，例如「24 passed」 */
  result?: string
  /** 首次收到此调用时的回复长度，旧记录没有此字段。 */
  textOffset?: number
  startedAt: string
  endedAt?: string
}
export type RoomToolPatch = Partial<RoomTool> & { id: string }

/** 每步最多保留的最近工具调用数，避免长回合把房间记录撑大。 */
export const ROOM_TOOL_LIMIT = 24
const terminal = new Set(['completed', 'failed', 'cancelled'])
const lines = (text: string | undefined) => (text ? text.split('\n') : [])

/**
 * 增删行数：按首尾公共行裁剪后统计。单处改动是精确值；
 * 同一文件多处分散改动时是上限（不做完整 diff，避免在事件流里做平方级比较）。
 */
export const diffCounts = (diffs: unknown): { added: number; removed: number } => {
  let added = 0, removed = 0
  for (const item of Array.isArray(diffs) ? diffs.slice(0, 20) : []) {
    const diff = item as { oldText?: unknown; newText?: unknown } | null
    if (!diff || typeof diff.newText !== 'string') continue
    const before = lines(typeof diff.oldText === 'string' ? diff.oldText : undefined), after = lines(diff.newText)
    let head = 0
    while (head < before.length && head < after.length && before[head] === after[head]) ++head
    let tail = 0
    while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) ++tail
    removed += before.length - head - tail
    added += after.length - head - tail
  }
  return { added, removed }
}

const firstPath = (event: { locations?: unknown; diffs?: unknown }): string | undefined => {
  for (const diff of Array.isArray(event.diffs) ? event.diffs : []) {
    const path = (diff as { path?: unknown } | null)?.path
    if (typeof path === 'string' && path) return path
  }
  for (const location of Array.isArray(event.locations) ? event.locations : []) {
    const path = (location as { path?: unknown } | null)?.path
    if (typeof path === 'string' && path) return path
  }
  return undefined
}

/** 只认输出里的真实计数，不推测测试是否通过。 */
export const resultSummary = (output: string | undefined): string | undefined => {
  if (!output) return undefined
  const found = [...output.slice(-4000).matchAll(/\b(\d+)\s+(passed|failed|skipped|errors?|warnings?)\b/giu)].map(match => `${match[1]} ${match[2]!.toLowerCase()}`)
  const unique = [...new Set(found)]
  return unique.length ? unique.slice(0, 3).join(' · ') : undefined
}

interface ToolEventLike { toolCallId?: unknown; title?: unknown; kind?: unknown; status?: unknown; at?: unknown; output?: unknown; locations?: unknown; diffs?: unknown; exitCode?: unknown }

/** 把引擎的 tool.call / tool.update 事件收敛成一次增量；字段缺失就不覆盖已有值。 */
export const roomToolFrom = (event: ToolEventLike): RoomToolPatch | undefined => {
  if (typeof event.toolCallId !== 'string' || !event.toolCallId) return undefined
  const patch: RoomToolPatch = { id: event.toolCallId.slice(0, 120) }
  if (typeof event.title === 'string' && event.title) patch.title = event.title.slice(0, 200)
  if (typeof event.kind === 'string' && event.kind) patch.kind = event.kind.slice(0, 40)
  if (typeof event.status === 'string' && event.status) patch.status = event.status.slice(0, 40)
  const at = typeof event.at === 'string' && event.at ? event.at : undefined
  if (at) patch.startedAt = at
  const path = firstPath(event)
  if (path) patch.path = path.slice(0, 4096)
  const { added, removed } = diffCounts(event.diffs)
  if (added || removed) { patch.added = added; patch.removed = removed }
  if (Number.isSafeInteger(event.exitCode)) patch.exitCode = event.exitCode as number
  const result = resultSummary(typeof event.output === 'string' ? event.output : undefined)
  if (result) patch.result = result
  if (at && typeof event.status === 'string' && terminal.has(event.status)) patch.endedAt = at
  return patch
}

/** 首次出现建条目，后续按 id 合并；起始时间以第一次事件为准，超出上限只留最近的。 */
export const mergeRoomTool = (tools: readonly RoomTool[] | undefined, patch: RoomToolPatch, textOffset?: number): RoomTool[] => {
  const list = tools ?? [], index = list.findIndex(tool => tool.id === patch.id)
  if (index < 0) {
    const created: RoomTool = { title: '工具调用', status: 'pending', startedAt: new Date().toISOString(), ...patch, ...(textOffset === undefined ? {} : { textOffset }) }
    const next = [...list, created]
    return next.length > ROOM_TOOL_LIMIT ? next.slice(next.length - ROOM_TOOL_LIMIT) : next
  }
  const current = list[index]!
  const merged: RoomTool = { ...current, ...patch, startedAt: current.startedAt }
  return list.map((tool, position) => (position === index ? merged : tool))
}
