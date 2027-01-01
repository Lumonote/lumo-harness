import type { ProjectWorkflow } from '../../../acp-engines/src/project-workflow-model.ts'
import { executionID, type RemoteRequest } from './chat-remote-api.ts'
import { mergeActivity, type Activity } from './plan-activity.ts'

export interface PlanNode {
  id: string; title: string; instruction: string; criteria: string[]; skills: string[]; depends: string[]
  policy: 'accepted' | 'completed'; worker: string; priority: number; milestone: string; due: string; days: number
}
export interface PlanSpec { title: string; cluster: string; reviewer: string; parallel: number; person_limit?: number; reminder_hours: number; nodes: PlanNode[] }
export interface Binding {
  run_cost?: number; retry_cost?: number; failed_cost?: number
  attempt?: number; run?: string
  delivery_attempts?: number; queued_since?: string; retry_at?: string; delivering?: boolean
  scheduling?: 'pending' | 'deferred' | 'queued'; avoid_node?: string; failure_kind?: string
  task?: string; state?: string; business?: string; node?: string; worker?: string; cost?: number; updated?: string; restricted?: boolean; issue?: string
  inputs?: Array<{ node: string; run: string; digest: string }>
}
export interface Plan {
  id: string; owner: string; project: string; room: string; source: string; revision: number; active: boolean; updated: string
  spec: PlanSpec; bindings: Record<string, Binding>
  pending?: { author: string; reason: string; spec: PlanSpec }
}
interface Revision { revision: number; spec: PlanSpec; at: string; author: string; reason: string }
export interface PlanPage { plans: Plan[]; history: Revision[] | null; user: string; role: string; realm: string; project: string; more: boolean; snapshot?: string; activity?: Activity }
export type Actor = { realm: string; userId: string }

export function blankNode(id: string): PlanNode {
  return { id, title: '', instruction: '', criteria: [], skills: [], depends: [], policy: 'accepted', worker: '', priority: 3, milestone: '', due: '', days: 0 }
}
export function newPlan(): PlanSpec {
  return { title: '', cluster: '', reviewer: '', parallel: 2, reminder_hours: 24, nodes: [blankNode('A')] }
}
// Only portable, user-previewed intent. Never serialize a room, repository,
// role instructions, session, attachment, tool output or check command.
export function workflowPlan(run: ProjectWorkflow): PlanSpec {
  return { ...newPlan(), title: run.goal, parallel: run.maxParallel, nodes: run.tasks.map(t => ({ ...blankNode(t.id), title: t.title,
    instruction: t.instruction, criteria: [...t.acceptanceCriteria], skills: [...t.capabilities], depends: [...t.dependsOn] })) }
}
export const planURL = (id: string) => {
  if (!executionID(id) || id === '.' || id === '..') throw new Error('项目标识无效')
  return `/lumo/api/projects/${id}/plans`
}

const positiveInt = (v: number, max: number, min = 1) => Number.isInteger(v) && v >= min && v <= max
const key = (v: string) => executionID(v) && v.length <= 160 && v !== '.' && v !== '..'
const bytes = (s: string) => new TextEncoder().encode(s).length
const text = (s: string, max: number) => typeof s === 'string' && !!s.trim() && [...s].length <= max
const field = (s: string, max: number) => typeof s === 'string' && bytes(s) <= max

// Check before locking a group snapshot, not just after sending it to Governance.
export function validatePlanSpec(spec: PlanSpec) {
  if (!text(spec.title, 6000) || !Array.isArray(spec.nodes) || !positiveInt(spec.nodes.length, 64)) throw new Error('请填写计划目标和 1 至 64 个任务')
  if (!positiveInt(spec.parallel, 16) || !positiveInt(spec.reminder_hours, 720)) throw new Error('并发应为 1 至 16，催办间隔应为 1 至 720 小时')
  if (!positiveInt(spec.person_limit ?? 0, 100, 0)) throw new Error('个人在办上限应为 0 至 100')
  if ((spec.cluster !== '' && !key(spec.cluster)) || !field(spec.reviewer, 160)) throw new Error('集群或评审联系人无效')
  for (const n of spec.nodes) {
    if (!key(n.id) || !text(n.title, 240) || !text(n.instruction, 8000) || !Array.isArray(n.criteria) || !positiveInt(n.criteria.length, 32)
      || !n.criteria.every(c => text(c, 2000))) throw new Error(`请核对 ${n.id} 的名称、说明和验收条款`)
    if (!Array.isArray(n.skills) || n.skills.length > 32 || !n.skills.every(v => field(v, 160) && v.trim()) || (n.worker !== '' && !key(n.worker))) throw new Error(`${n.id} 的能力要求或负责人无效`)
    if (!Array.isArray(n.depends) || new Set(n.depends).size !== n.depends.length || !['completed','accepted'].includes(n.policy)) throw new Error(`${n.id} 的前置条件无效`)
    if (!positiveInt(n.days, 3650, 0) || !positiveInt(n.priority, 9, 0) || !field(n.milestone, 240)) throw new Error(`${n.id} 的工期、优先级或里程碑无效`)
    if (n.due !== '' && (!/^\d{4}-\d{2}-\d{2}$/u.test(n.due) || !Number.isFinite(Date.parse(n.due)) || day(new Date(n.due)) !== n.due)) throw new Error(`${n.id} 的承诺日期无效`)
  }
  planSchedule(spec.nodes)
}

function validateBindings(p: Plan) {
  const ids = new Set(p.spec.nodes.map(n => n.id))
  const bindings: Plan['bindings'] = Object.create(null)
  for (const [id, b] of Object.entries(p.bindings)) {
    if (!ids.has(id) || !b || typeof b !== 'object' || (b.task !== undefined && !key(b.task))
      || (b.attempt !== undefined && !positiveInt(b.attempt, Number.MAX_SAFE_INTEGER))
      || (b.run !== undefined && (!key(b.run) || !b.task || !b.attempt))
      || (b.scheduling !== undefined && (!['pending','deferred','queued'].includes(b.scheduling) || !b.run || b.state !== 'QUEUED' || !!b.node))
      || (b.delivery_attempts !== undefined && !positiveInt(b.delivery_attempts,Number.MAX_SAFE_INTEGER,0))
      || [b.queued_since,b.retry_at].some(t => t !== undefined && (typeof t !== 'string' || !Number.isFinite(Date.parse(t))))
      || (b.delivering !== undefined && typeof b.delivering !== 'boolean')
      || (b.avoid_node !== undefined && (!b.run || !executionID(b.avoid_node)))
      || (b.failure_kind !== undefined && typeof b.failure_kind !== 'string')
      || [b.cost,b.run_cost,b.retry_cost,b.failed_cost].some(v => v !== undefined && (!Number.isFinite(v) || v < 0)) || (b.updated !== undefined && !Number.isFinite(Date.parse(b.updated)))
      || [b.node,b.worker,b.issue,b.business,b.state].some(v => v !== undefined && typeof v !== 'string')
      || (b.inputs && (!Array.isArray(b.inputs) || !b.inputs.every(v => ids.has(v.node) && key(v.run) && /^[a-f0-9]{64}$/u.test(v.digest))))) throw new Error('计划执行记录无效')
    bindings[id] = b.restricted ? { restricted: true } : b
  }
  return bindings
}

export class PlanScopeError extends Error {}
export async function readPlans(request: RemoteRequest, project: string, params: URLSearchParams, signal: AbortSignal, actor?: Actor, previous?: PlanPage): Promise<PlanPage> {
  const response = await request<PlanPage & { unchanged?: boolean }>(`${planURL(project)}?${params}`, { signal, cache: 'no-store' })
  if (response.snapshot !== undefined && !/^[a-f0-9]{64}$/u.test(response.snapshot)) throw Error('计划快照无效')
  if (previous && (previous.project !== project || previous.realm !== response.realm || previous.user !== response.user
    || previous.plans.length !== 1 || previous.plans[0]?.id !== params.get('id'))) throw new PlanScopeError('账号或项目已变化，请重新打开项目')
  if (response.unchanged && (!previous?.snapshot || response.snapshot !== previous.snapshot || params.get('known') !== previous.snapshot || previous.role !== response.role)) throw new PlanScopeError('计划权限或版本已变化，请刷新项目')
  const page = response.unchanged && previous ? { ...response, plans: previous.plans, history: previous.history } : response
  if (page.project !== project || !page.realm || !page.user || (actor && (actor.realm !== page.realm || actor.userId !== page.user)) || !Array.isArray(page.plans)
    || page.plans.some(p => !executionID(p.id) || p.project !== project || !p.bindings || !Array.isArray(p.spec?.nodes) || (params.get('id') && p.id !== params.get('id'))
      || (params.get('room') && (p.room !== params.get('room') || p.owner !== page.user)))) throw new PlanScopeError('账号或项目已变化，请重新打开项目')
  if (typeof page.more !== 'boolean' || !['owner','editor','viewer'].includes(page.role) || (page.history != null && !Array.isArray(page.history))) throw new Error('项目计划响应无效')
  for (const p of response.unchanged ? [] : page.plans) {
    if (!key(p.source) || (p.room !== '' && !key(p.room)) || !text(p.owner, 160) || !positiveInt(p.revision, Number.MAX_SAFE_INTEGER) || typeof p.active !== 'boolean') throw new Error('计划版本或来源无效')
    validatePlanSpec(p.spec)
    if (p.pending) {
      if (p.active || p.pending.author !== p.owner || !text(p.pending.reason, 2000)) throw new Error('变更申请无效')
      validatePlanSpec(p.pending.spec)
    }
  }
  for (const h of response.unchanged ? [] : page.history ?? []) {
    if (!text(h.author, 160) || !text(h.reason, 2048) || !positiveInt(h.revision, Number.MAX_SAFE_INTEGER)) throw new Error('历史版本无效')
    validatePlanSpec(h.spec)
  }
  const plans = response.unchanged ? page.plans : page.plans.map(p => ({ ...p, bindings: validateBindings(p) }))
  const result: PlanPage = { plans, history: page.history, user: page.user, role: page.role, realm: page.realm, project, more: page.more,
    ...(page.snapshot ? { snapshot: page.snapshot } : {}) }
  if (page.activity && plans.length === 1 && params.get('events') === '1') result.activity = mergeActivity(plans[0]!, page.activity, params, previous?.activity)
  return result
}
interface PlanCandidate { worker_id: string; display_name: string; active_tasks: number; eligible: boolean; reason: string }

async function previewPlan(request: RemoteRequest, project: string, actor: Actor, body: object) {
  const response = await request<{ project: string; user: string; realm: string; valid?: boolean; candidates?: PlanCandidate[] }>(planURL(project), {
    method: 'POST', body: JSON.stringify({ ...body, expected_realm: actor.realm, expected_user: actor.userId }),
  })
  if (response.project !== project || response.user !== actor.userId || response.realm !== actor.realm) throw new Error('账号或项目已变化，请重新打开项目')
  return response
}

export async function preflightPlan(request: RemoteRequest, project: string, actor: Actor, room: string, source: string, spec: PlanSpec) {
  const result = await previewPlan(request, project, actor, { action: 'preflight', room, source, spec })
  if (result.valid !== true) throw new Error('服务器未确认计划，未锁定本地流程')
}

export async function planCandidates(request: RemoteRequest, project: string, actor: Actor, node: PlanNode, limit: number) {
  const { candidates } = await previewPlan(request, project, actor, {
    action: 'preview', spec: { person_limit: limit, nodes: [{ instruction: node.instruction, skills: node.skills }] },
  })
  if (!Array.isArray(candidates) || !candidates.every(c => c && key(c.worker_id) && typeof c.eligible === 'boolean'
    && typeof c.display_name === 'string' && typeof c.reason === 'string' && positiveInt(c.active_tasks, Number.MAX_SAFE_INTEGER, 0))) throw new Error('执行资源列表不可用')
  return candidates
}

export async function changePlan(request: RemoteRequest, project: string, actor: Actor, body: object) {
  const response = await request<{ id: string; project: string }>(planURL(project), { method: 'POST', body: JSON.stringify({...body,expected_realm:actor.realm,expected_user:actor.userId}) })
  if (response.project !== project || !executionID(response.id)) throw new Error('未收到有效的项目回执，请刷新核对')
  return response.id
}

const business: Record<string, string> = { DRAFT: '草稿', ROUTING: '待分派', ASSIGNED: '已分派', EXECUTING: '执行中', VERIFYING: '待核验', IN_REVIEW: '待评审', AWAITING_REVIEW: '待评审', DONE: '已验收', REJECTED: '已驳回', ARCHIVED: '已归档' }
const execution: Record<string, string> = { ASSIGNED: '已分派', QUEUED: '排队中', RUNNING: '执行中', CANCELLING: '等待停止确认', BLOCKED: '已阻塞', COMPLETED: '执行结束', FAILED: '执行失败', CANCELLED: '已取消' }
export const deliveryLabel = (state: string) => business[state] ?? state
export const runLabel = (state: string) => execution[state] ?? state

export function failureLabel(kind?: string) {
  switch (kind) {
    case 'node_lost': return '节点失联'
    case 'orphaned': return '执行停滞，调度器已回收'
    case 'scheduler_failed': return '调度失败'
    default: return ''
  }
}

export function schedulingLabel(b: Binding) {
  if (b.state !== 'QUEUED' || b.node) return ''
  const status = b.delivering ? '正在提交调度' : b.scheduling === 'pending' ? '等待提交调度'
    : b.scheduling === 'deferred' ? '调度请求发送失败，将自动重试'
      : b.scheduling === 'queued' ? '调度器已接收，等待可用节点' : '等待节点调度'
  const clock = (value: string) => new Date(value).toISOString().slice(5,19).replace('T',' ') + ' UTC'
  return [status, b.delivery_attempts ? `已尝试投递 ${b.delivery_attempts} 次` : '',
    b.queued_since ? `排队始于 ${clock(b.queued_since)}` : '', b.retry_at && !b.delivering ? `计划重试 ${clock(b.retry_at)}` : ''].filter(Boolean).join(' · ')
}

// The business workflow can remain EXECUTING after the current run has failed.
// Keep review/acceptance outcomes, but avoid reporting a stopped run as active.
export function deliveryOutcome(state?: string, runState?: string) {
  if (!state || ['ASSIGNED','EXECUTING'].includes(state)) return ''
  if (state === 'DONE' && runState !== 'COMPLETED') return '验收状态待核对'
  return deliveryLabel(state)
}

function executionLabel(b: Binding) {
  if (!b.state) return b.issue || ''
  const status = schedulingLabel(b) || runLabel(b.state)
  return [status, b.state === 'FAILED' && failureLabel(b.failure_kind), deliveryOutcome(b.business, b.state)].filter(Boolean).join(' · ')
}

export const accepted = (b?: Binding) => b?.state === 'COMPLETED' && b.business === 'DONE'
export const money = (value?: number) => value === undefined ? '暂无计量' : `$${value.toFixed(value > 0 && value < 0.0001 ? 6 : 4)}`
export const day = (when: Date) => when.toISOString().slice(0, 10)
export const addDays = (date: Date, n: number) => day(new Date(date.getTime() + n * 86400000))

export function planSchedule(nodes: PlanNode[], bindings: Plan['bindings'] = {}) {
  const map = new Map(nodes.map(n => [n.id, n])), visiting = new Set<string>()
  const times = new Map<string, { start: number; end: number; path: string[] }>()
  const visit = (id: string): { start: number; end: number; path: string[] } => {
    const node = map.get(id), known = times.get(id)
    if (known) return known
    if (!node || visiting.has(id)) throw new Error('前置任务不存在或形成了循环依赖')
    visiting.add(id)
    const longest = node.depends.map(visit).sort((a,b) => b.end - a.end)[0]
    const start = longest?.end ?? 0, end = start + (accepted(bindings[id]) ? 0 : node.days)
    const result = { start, end, path: [...(longest?.path ?? []), ...(end > start ? [id] : [])] }
    visiting.delete(id); times.set(id, result); return result
  }
  if (map.size !== nodes.length) throw new Error('存在重复的任务标识')
  const longest = nodes.map(n => visit(n.id)).sort((a,b) => b.end - a.end)[0]
  const known = nodes.every(n => accepted(bindings[n.id]) || n.days > 0 && !bindings[n.id]?.restricted)
  return { known, times, days: known ? longest?.end ?? 0 : undefined, path: known ? longest?.path ?? [] : [] }
}

export function changedNodes(before: PlanSpec, after: PlanSpec) {
  const changed = new Set<string>()
  for (const n of [...after.nodes, ...before.nodes]) {
    const old = before.nodes.find(v => v.id === n.id), next = after.nodes.find(v => v.id === n.id)
    if (!old || !next || (Object.keys(old) as (keyof PlanNode)[]).some(k => JSON.stringify(old[k]) !== JSON.stringify(next[k]))) changed.add(n.id)
  }
  const impacted = new Set(changed)
  for (let i = 0; i < after.nodes.length; i++) for (const n of after.nodes) if (n.depends.some(d => impacted.has(d))) impacted.add(n.id)
  return { changed: [...changed], downstream: [...impacted].filter(id => !changed.has(id)) }
}

export function analyzePlan(p: Plan, now = new Date()) {
  const schedule = planSchedule(p.spec.nodes, p.bindings)
  const rows = p.spec.nodes.map(n => {
    const b: Binding = p.bindings[n.id] ?? {}, done = accepted(b), restricted = !!b.restricted
    const waiting = b.task || restricted ? [] : n.depends.filter(id => {
      const dep = p.bindings[id]
      return n.policy === 'completed' ? dep?.state !== 'COMPLETED' || ['REJECTED','ARCHIVED'].includes(dep.business ?? '') : !accepted(dep)
    })
    const review = !restricted && ['IN_REVIEW','VERIFYING','AWAITING_REVIEW'].includes(b.business ?? '')
    const blocked = !restricted && !!(b.issue || waiting.length || ['BLOCKED','FAILED','CANCELLED'].includes(b.state ?? '') || b.business === 'REJECTED')
    const overdue = !restricted && !done && !!n.due && n.due < day(now)
    const stale = !restricted && !done && !!b.updated && now.getTime() - Date.parse(b.updated) >= p.spec.reminder_hours * 3600000
    const timing = schedule.times.get(n.id)!
    const forecast = !done && schedule.known ? addDays(now, timing.end - 1) : ''
    const late = !!(n.due && forecast && forecast > n.due)
    const who = review ? p.spec.reviewer || '待指定评审人' : b.worker || n.worker || p.owner
    const state = restricted ? '无执行详情权限' : executionLabel(b) || (waiting.length ? `等待 ${waiting.join('、')}` : p.active ? '等待派单' : '未派单')
    const action = restricted ? '' : done ? '查看交付' : review ? '核对证据并评审' : waiting.length ? '处理前置任务' : b.issue ? '核对派单条件' : blocked ? '核查失败或改派' : stale ? '催办进度' : overdue || late ? '评估改期' : ''
    return { n, b, done, restricted, review, blocked, waiting, stale, overdue, late, forecast, timing, who, state, action }
  })
  const measured = rows.filter(r => !r.restricted && r.b.cost !== undefined)
  const completed = rows.filter(r => r.done)
  const spent = measured.length ? measured.reduce((total,r) => total + r.b.cost!,0) : undefined
  const priced = completed.filter(r => r.b.cost !== undefined && r.n.days > 0)
  const totalDays = priced.reduce((sum,r) => sum + r.n.days,0)
  const forecastCost = totalDays && schedule.known && completed.length === priced.length ? priced.reduce((sum,r) => sum + r.b.cost!,0) / totalDays * rows.reduce((sum,r) => sum + r.n.days,0) : undefined
  const reminders = rows.filter(r => !r.done && !r.restricted && (r.blocked || r.review || r.overdue || r.stale || r.late))
  return { rows, schedule, completed, reminders, spent, measured: measured.length, forecastCost }
}
export type PlanRow = ReturnType<typeof analyzePlan>['rows'][number]

export function projectReport(p: Plan, period: '日报'|'周报'|'交付报告', now = new Date()) {
  const a = analyzePlan(p,now), since = addDays(now,period === '周报' ? -6 : 0)
  const rows = a.rows.filter(r => !r.restricted && (period === '交付报告' || (r.b.updated && day(new Date(r.b.updated)) >= since)))
  return [`# ${p.spec.title} · ${period}`, `${day(now)} · v${p.revision} · 已验收 ${a.completed.length}/${a.rows.length} · 已归因 ${money(a.spent)}`,
    '## 当前风险与待办', ...a.reminders.map(r => `- ${r.n.title}：${r.state}，${r.who} · ${r.action}${r.n.due ? ` · 承诺 ${r.n.due}` : ''}`),
    period === '交付报告' ? '## 交付清单' : `## ${since} 起更新的任务`, ...rows.map(r => `- ${r.n.title} · ${r.state} · ${r.b.task || '未派单'} · ${r.who}${period === '交付报告' ? `\n  验收：${r.n.criteria.join('；')}` : ''}`)].join('\n')
}
