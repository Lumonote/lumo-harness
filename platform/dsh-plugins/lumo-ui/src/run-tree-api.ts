/**
 * 运行树后端（P0-3）：
 *   1. 采集：只读监听 dsh 扩展点 `subagent/start` / `subagent/end`（dsh 不改），得到子 Agent 父子关系；
 *   2. 持久化：事件日志追加写 JSONL（与 skillhub 等同样落在 `.lumo/` 下的本地文件），启动时重放；
 *   3. 接口：`GET /lumo/api/run-tree`（快照，可按 rootTaskId / sessionIds 过滤）、
 *      `GET /lumo/api/run-tree/events`（SSE 增量，帧为 RunTreeDelta）、
 *      `POST /lumo/api/run-tree/links`（前端/治理面把 task、run 及其 session_ref 登记进来，
 *      让根级子 Agent 能挂到 run 下）、`POST /lumo/api/run-tree/asks`（Ask 关联/解除）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { ASK_RUN_TREE_EVENT } from '../../../shared/seam-contracts/asks.ts'
import { applyRunTreeEvent, emptyRunTree, HANDOFF_PHASES, REMOTE_HANDOFF_EVENT, runNodeId, selectRootTask, subagentNodeId, type HandoffNotice, type RemoteHandoff, type RunTreeDelta, type RunTreeEvent, type RunTreeNode, type RunTreeState } from '../../../shared/seam-contracts/run-tree.ts'

const MAX_NODES = 5000

export class RunTreeStore {
  private state: RunTreeState = emptyRunTree()
  private readonly listeners = new Set<(delta: RunTreeDelta) => void>()
  constructor(private readonly file?: string, private readonly maxNodes = MAX_NODES) {
    if (!Number.isSafeInteger(maxNodes) || maxNodes < 1) throw new Error('run tree node limit must be a positive integer')
    if (file && existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue
        try { this.state = applyRunTreeEvent(this.state, JSON.parse(line) as RunTreeEvent) } catch { /* 坏行跳过，不中断重放 */ }
      }
    }
  }
  apply(event: RunTreeEvent): RunTreeDelta {
    const previous = this.state
    this.state = applyRunTreeEvent(this.state, event)
    const targetId = targetNodeId(this.state, event)
    if (Object.keys(this.state.nodes).length > this.maxNodes) this.prune(targetId)
    if (this.file) {
      try { mkdirSync(dirname(this.file), { recursive: true }); appendFileSync(this.file, `${JSON.stringify(event)}\n`) } catch { /* 持久化失败不影响内存视图 */ }
    }
    const current = targetId ? this.state.nodes[targetId] : undefined
    // A client may reconnect after the event that made this incoming event
    // stale. Publish the authoritative node so that it cannot replay the raw
    // stale event against a snapshot that lacks reducer tombstones.
    const publishedEvent = current && previous.nodes[targetId!] === current
      ? { type: 'node.upsert' as const, node: structuredClone(current) }
      : event
    const delta = { seq: this.state.seq, event: publishedEvent }
    for (const listener of this.listeners) { try { listener(delta) } catch { /* 单个订阅者异常不影响其他 */ } }
    return delta
  }
  snapshot(filter: { rootTaskId?: string; sessionIds?: string[] } = {}): { seq: number; nodes: RunTreeNode[] } {
    let nodes = filter.rootTaskId ? selectRootTask(this.state, filter.rootTaskId) : Object.values(this.state.nodes)
    if (filter.sessionIds?.length) {
      const wanted = new Set(filter.sessionIds.map(id => this.state.sessions[id]).filter((id): id is string => !!id))
      nodes = nodes.filter(n => n.kind !== 'subagent' || wanted.has(n.id) || subtreeOf(this.state, n, wanted))
    }
    return { seq: this.state.seq, nodes }
  }
  subscribe(listener: (delta: RunTreeDelta) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  recordHandoff({ childSessionId, steps }: HandoffNotice): void {
    const id = subagentNodeId(childSessionId)
    // A delayed diagnostic may not retarget another session or roll back a
    // later transfer. Cleanup updates can still arrive after subagent/end.
    if ([childSessionId, ...steps.map(step => step.toRun)].some(key => {
      const owner = this.state.sessions[key]
      return owner !== undefined && owner !== id
    })) return
    const previous = this.state.nodes[id]?.handoffs ?? []
    for (const [index, step] of previous.entries()) {
      const next = steps[index]
      if (!next || step.toRun !== next.toRun || step.fromNode !== next.fromNode || step.startedAt !== next.startedAt
        || step.updatedAt > next.updatedAt || (step.toNode && step.toNode !== next.toNode)
        || (step.acceptedAt !== undefined && step.acceptedAt !== next.acceptedAt)) return
      if (['completed', 'aborted', 'failed', 'lost', 'limit', 'setup_failed', 'hung'].includes(step.phase) && step.phase !== next.phase) return
    }
    this.apply({ type: 'node.upsert', node: { kind: 'subagent', id, sessionId: childSessionId, handoffs: steps } })
  }
  /** 超限时丢弃最早结束的终态子 Agent（内存视图；日志保留供审计） */
  private prune(protectedNodeId?: string): void {
    const nodes = { ...this.state.nodes }
    const sessions = { ...this.state.sessions }, resume = { ...this.state.resume }
    const target = Math.max(0, Object.keys(nodes).length - this.maxNodes)
    const childCounts = new Map<string, number>()
    for (const node of Object.values(nodes)) if (node.parentId) childCounts.set(node.parentId, (childCounts.get(node.parentId) ?? 0) + 1)
    const candidates = Object.values(nodes).filter(node => node.id !== protectedNodeId && node.kind === 'subagent' && !!node.endedAt && !childCounts.get(node.id))
      .sort((a, b) => (a.endedAt ?? '').localeCompare(b.endedAt ?? ''))
    const insertCandidate = (node: RunTreeNode) => {
      let low = 0, high = candidates.length
      while (low < high) {
        const middle = (low + high) >>> 1
        if ((candidates[middle]!.endedAt ?? '').localeCompare(node.endedAt ?? '') <= 0) low = middle + 1
        else high = middle
      }
      candidates.splice(low, 0, node)
    }
    let removed = 0
    while (removed < target) {
      // Prune leaves only. Removing a completed parent while a child still
      // runs would sever the live subtree and break session-filtered views.
      const leaf = candidates.shift()
      if (!leaf) break
      delete nodes[leaf.id]
      if (leaf.sessionId && sessions[leaf.sessionId] === leaf.id) delete sessions[leaf.sessionId]
      for (const step of leaf.handoffs ?? []) if (sessions[step.toRun] === leaf.id) delete sessions[step.toRun]
      delete resume[leaf.id]
      if (leaf.parentId) {
        const count = (childCounts.get(leaf.parentId) ?? 1) - 1
        childCounts.set(leaf.parentId, count)
        const parent = nodes[leaf.parentId]
        if (count === 0 && parent?.id !== protectedNodeId && parent?.kind === 'subagent' && parent.endedAt) insertCandidate(parent)
      }
      removed++
    }
    this.state = { ...this.state, nodes, sessions, resume }
  }
}

function targetNodeId(state: RunTreeState, event: RunTreeEvent): string | undefined {
  if (event.type === 'node.upsert') return event.node.id
  if (event.type === 'subagent.start' || event.type === 'subagent.end') return subagentNodeId(event.childSessionId)
  if (event.sessionRef && state.sessions[event.sessionRef]) return state.sessions[event.sessionRef]
  if (event.runId) {
    const run = runNodeId(event.runId)
    if (state.nodes[run]) return run
    const child = Object.values(state.nodes).find(node => node.kind === 'subagent' && node.detail === `dsh-run:${event.runId}`)
    if (child) return child.id
  }
  if (event.type === 'ask.resolved') return Object.values(state.nodes).find(node => node.askIds.includes(event.askId))?.id
  return undefined
}

function subtreeOf(state: RunTreeState, node: RunTreeNode, ancestors: Set<string>): boolean {
  const seen = new Set<string>()
  let id = node.parentId
  while (id !== undefined && !seen.has(id)) {
    seen.add(id)
    const parent = state.nodes[id]
    if (parent === undefined) return false
    if (ancestors.has(parent.id)) return true
    id = parent.parentId
  }
  return false
}

interface SubagentInfoLike { runId: string; provider: string; parentSessionId: string; id: string; stopReason?: string; lastAssistantMessage?: ReadonlyArray<{ type?: string; text?: string }> }
type LooseOn = { on(name: string, listener: (info: SubagentInfoLike) => void): () => void }

/** 监听 dsh 子 Agent 生命周期。dsh 未装配 subagent 时事件永不触发，无副作用。 */
export function registerRunTreeCollector(ctx: Context, store: RunTreeStore): void {
  const on = (ctx as unknown as LooseOn).on.bind(ctx)
  on('subagent/start', info => {
    store.apply({ type: 'subagent.start', runId: String(info.runId), childSessionId: String(info.id), parentSessionId: String(info.parentSessionId), provider: info.provider, at: new Date().toISOString() })
  })
  // P0-1：连接器 / owned-chat 等来源广播的 Ask 关联（带 run_id / session_ref），服务端直接挂树。
  ;(ctx as unknown as { on(name: string, listener: (link: unknown) => void): () => void }).on(ASK_RUN_TREE_EVENT, link => {
    const events = askEvents(link)
    if (typeof events !== 'string') for (const event of events) store.apply(event)
  })
  ;(ctx as unknown as { on(name: string, listener: (notice: unknown) => void): () => void }).on(REMOTE_HANDOFF_EVENT, value => {
    const notice = parseHandoff(value)
    if (notice) store.recordHandoff(notice)
  })
  on('subagent/end', info => {
    const summary = info.lastAssistantMessage?.map(b => (b.type === 'text' ? b.text ?? '' : '')).join('').trim()
    store.apply({ type: 'subagent.end', runId: String(info.runId), childSessionId: String(info.id), parentSessionId: String(info.parentSessionId), provider: info.provider, stopReason: info.stopReason ?? 'error', at: new Date().toISOString(), ...(summary ? { summary } : {}) })
  })
}

const ID = /^[A-Za-z0-9._:@/-]{1,200}$/u
const STATUSES = new Set(['pending', 'running', 'awaiting_ask', 'succeeded', 'failed', 'cancelled'])

// Allowlist individual fields so that prompt, seed and raw transport errors
// cannot be copied into the persistent journal or streamed to browsers.
function parseHandoff(value: unknown): HandoffNotice | undefined {
  const notice = value as Partial<HandoffNotice> | null
  const validId = (id: unknown): id is string => typeof id === 'string' && ID.test(id)
  const validCount = (n: number) => Number.isSafeInteger(n) && n >= 0
  if (!validId(notice?.childSessionId) || !Array.isArray(notice.steps) || !notice.steps.length || notice.steps.length > 3) return
  const steps: RemoteHandoff[] = []
  const seen = new Set([notice.childSessionId])
  const nodes = new Set<string>()
  for (const raw of notice.steps) {
    if (!raw || !HANDOFF_PHASES.includes(raw.phase)) return
    const { phase, fromRun, fromNode, toRun, toNode, checkpointEvents, startedAt, acceptedAt, updatedAt } = raw
    const prev = steps.at(-1)
    if (fromRun !== (prev?.toRun ?? notice.childSessionId) || !validId(fromNode) || !validId(toRun) || seen.has(toRun)) return
    if (prev && (prev.phase !== 'hung' || prev.toNode !== fromNode)) return
    nodes.add(fromNode)
    if (toNode !== undefined && (!validId(toNode) || nodes.has(toNode))) return
    if (!validCount(checkpointEvents) || !validCount(startedAt) || !validCount(updatedAt) || updatedAt < startedAt) return
    if (acceptedAt !== undefined && (!toNode || !validCount(acceptedAt) || acceptedAt < startedAt || acceptedAt > updatedAt)) return
    seen.add(toRun)
    steps.push({ phase, fromRun, fromNode, toRun, checkpointEvents, startedAt, updatedAt,
      ...(toNode ? { toNode } : {}), ...(acceptedAt !== undefined ? { acceptedAt } : {}) })
  }
  return { childSessionId: notice.childSessionId, steps }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

export interface RunTreeRouteDeps { readBody: (req: IncomingMessage) => Promise<Buffer> }

/** 处理了返回 true；未匹配返回 false。 */
export async function handleRunTreeRoute(req: IncomingMessage, res: ServerResponse, pathname: string, store: RunTreeStore | undefined, deps: RunTreeRouteDeps): Promise<boolean> {
  if (!pathname.startsWith('/lumo/api/run-tree')) return false
  if (store === undefined) { json(res, 503, { error: '运行树未装配' }); return true }
  if (req.method === 'GET' && pathname === '/lumo/api/run-tree') {
    const params = new URL(req.url ?? '/', 'http://lumo.local').searchParams
    const rootTaskId = params.get('rootTaskId') ?? undefined
    const sessionIds = (params.get('sessionIds') ?? '').split(',').map(s => s.trim()).filter(s => ID.test(s)).slice(0, 200)
    if (rootTaskId !== undefined && !ID.test(rootTaskId)) { json(res, 400, { error: 'invalid rootTaskId' }); return true }
    json(res, 200, store.snapshot({ ...(rootTaskId ? { rootTaskId } : {}), ...(sessionIds.length ? { sessionIds } : {}) }))
    return true
  }
  if (req.method === 'GET' && pathname === '/lumo/api/run-tree/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
    res.write(`event: hello\ndata: ${JSON.stringify({ seq: store.snapshot().seq })}\n\n`)
    const off = store.subscribe(delta => { res.write(`event: delta\ndata: ${JSON.stringify(delta)}\n\n`) })
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000)
    ping.unref?.()
    res.once('close', () => { off(); clearInterval(ping) })
    return true
  }
  if (req.method === 'POST' && (pathname === '/lumo/api/run-tree/links' || pathname === '/lumo/api/run-tree/asks')) {
    let body: unknown
    try { body = JSON.parse((await deps.readBody(req)).toString('utf8') || '{}') } catch { json(res, 400, { error: 'invalid json' }); return true }
    const events = pathname.endsWith('/links') ? linkEvents(body) : askEvents(body)
    if (typeof events === 'string') { json(res, 400, { error: events }); return true }
    let seq = 0
    for (const event of events) seq = store.apply(event).seq
    json(res, 200, { applied: events.length, seq })
    return true
  }
  json(res, 404, { error: 'unknown run-tree route' })
  return true
}

/** body: { nodes: [{ id, kind: 'task'|'run', parentId?, sessionId?, status?, title?, agent?, model?, startedAt?, endedAt? }] } */
export function linkEvents(body: unknown): RunTreeEvent[] | string {
  const list = (body as { nodes?: unknown })?.nodes
  if (!Array.isArray(list) || list.length > 200) return 'nodes must be an array (≤200)'
  const out: RunTreeEvent[] = []
  for (const raw of list as Array<Record<string, unknown>>) {
    if (!raw || typeof raw !== 'object') return 'invalid node'
    const id = raw.id, kind = raw.kind
    if (typeof id !== 'string' || !ID.test(id) || (kind !== 'task' && kind !== 'run')) return 'invalid node id/kind'
    const node: Extract<RunTreeEvent, {type:'node.upsert'}>['node'] = { id, kind }
    for (const key of ['parentId', 'sessionId', 'title', 'agent', 'model', 'startedAt', 'endedAt', 'detail'] as const) {
      if (typeof raw[key] === 'string') node[key] = (raw[key] as string).slice(0, 500)
    }
    if (typeof raw.status === 'string') { if (!STATUSES.has(raw.status)) return 'invalid status'; node.status = raw.status as RunTreeNode['status'] }
    out.push({ type: 'node.upsert', node })
  }
  return out
}

/** body: { askId, state: 'pending'|'resolved', runId?, sessionRef? }，与 P0-1 Ask.source.run_id / session_ref 对齐 */
export function askEvents(body: unknown): RunTreeEvent[] | string {
  const b = body as { askId?: unknown; state?: unknown; runId?: unknown; sessionRef?: unknown }
  if (typeof b?.askId !== 'string' || !ID.test(b.askId)) return 'invalid askId'
  const runId = typeof b.runId === 'string' && ID.test(b.runId) ? b.runId : undefined
  const sessionRef = typeof b.sessionRef === 'string' && ID.test(b.sessionRef) ? b.sessionRef : undefined
  if (b.state === 'pending') return [{ type: 'ask.pending', askId: b.askId, ...(runId ? { runId } : {}), ...(sessionRef ? { sessionRef } : {}) }]
  if (b.state === 'resolved') return [{ type: 'ask.resolved', askId: b.askId, ...(runId ? { runId } : {}), ...(sessionRef ? { sessionRef } : {}) }]
  return 'state must be pending|resolved'
}
