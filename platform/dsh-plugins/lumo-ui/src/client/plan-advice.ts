import { accepted, addDays, blankNode, newPlan, type Binding, type Plan, type PlanNode, type PlanRow, type PlanSpec } from './project-plan.ts'
import type { Activity } from './plan-activity.ts'

// Copy only the shared planning contract. Running a template must never reuse
// another execution's worker, cluster, receipt, deadline or source identity.
export function reusableSpec(plan: Plan): PlanSpec {
  if (plan.spec.nodes.some(n => plan.bindings[n.id]?.restricted)) throw Error('含受限任务的计划不可复用')
  return { ...newPlan(), title: plan.spec.title, parallel: plan.spec.parallel,
    person_limit: plan.spec.person_limit ?? 0, reminder_hours: plan.spec.reminder_hours,
    nodes: plan.spec.nodes.map(n => ({ ...blankNode(n.id), title: n.title, instruction: n.instruction,
      skills: [...n.skills], criteria: [...n.criteria], depends: [...n.depends], days: n.days, priority: n.priority,
      policy: n.policy, milestone: n.milestone })) }
}

const capability = (n: PlanNode) => JSON.stringify([...new Set(n.skills)].sort())
const millis = 86400000

// Duration is measured from placement creation through the result on the
// SAME accepted run. Missing/partial event pages and older attempts are ignored.
export function durationHistory(rows: PlanRow[], activity?: Activity) {
  const samples = new Map<string, number[]>()
  if (!activity) return samples
  for (const r of rows) {
    if (r.restricted || !r.done || !r.n.skills.length || !r.b.run || !r.b.task) continue
    const events = activity.events.filter(e => e.task === r.b.task && e.run === r.b.run && e.attempt === r.b.attempt)
    const created = events.find(e => e.kind === 'run_created')
    const result = events.find(e => e.kind === 'execution_result' && e.state === 'COMPLETED')
    if (!created || !result) continue
    const elapsed = Date.parse(result.at) - Date.parse(created.at)
    if (!(elapsed > 0 && elapsed <= 3650 * millis)) continue
    const key = capability(r.n)
    const group = samples.get(key) ?? []
    group.push(Math.ceil(elapsed / millis))
    samples.set(key, group)
  }
  return samples
}

// Preserve the server's competence order for ties, and compare costs only
// when all peers under consideration have a measured sample. Never re-enable
// an ineligible worker or let the client submit an assignment automatically.
interface Candidate { worker_id: string; display_name: string; active_tasks: number; eligible?: boolean }
export function recommendWorkers(plan: Plan, node: PlanNode, candidates: Candidate[]) {
  const key = capability(node)
  const workers = new Map<string,Binding[]>()
  if (node.skills.length) for (const n of plan.spec.nodes) {
    const b = plan.bindings[n.id]
    if (n.id === node.id || capability(n) !== key || !b?.worker || !b.task || b.restricted) continue
    if (!accepted(b) && b.state !== 'FAILED' && b.business !== 'REJECTED') continue
    const facts = workers.get(b.worker) ?? []
    facts.push(b)
    workers.set(b.worker,facts)
  }
  const ranked = candidates.filter(c => c.eligible !== false).map(candidate => {
    const facts = workers.get(candidate.worker_id) ?? []
    const delivered = facts.filter(accepted)
    const prices = delivered.flatMap(b => b.cost === undefined ? [] : [b.cost])
    const mean = prices.length && prices.length === delivered.length ? prices.reduce((a,b) => a+b, 0) / prices.length : undefined
    return { ...candidate, completed: delivered.length, total: facts.length, mean }
  })
  const reliability = (c: typeof ranked[number]) => (c.completed + 1) / (c.total + 2)
  const peerGroup = (c: typeof ranked[number]) => `${c.active_tasks}/${reliability(c)}`
  const unpriced = new Set(ranked.filter(c => c.mean === undefined).map(peerGroup))
  return ranked.sort((a,b) => a.active_tasks - b.active_tasks || reliability(b) - reliability(a)
    || (unpriced.has(peerGroup(a)) ? 0 : a.mean! - b.mean!))
}

export function waitingCounts(rows: PlanRow[]) {
  const edges = new Map<string, string[]>()
  for (const r of rows) if (!r.restricted && !r.done) for (const key of r.waiting) {
    const next = edges.get(key) ?? []
    next.push(r.n.id)
    edges.set(key, next)
  }
  return (id: string) => {
    const seen = new Set([id])
    for (const key of seen) for (const child of edges.get(key) ?? []) seen.add(child)
    return seen.size - 1
  }
}

interface Slot {
  id: string; start: number; end: number; forecast: string; late: number; reason: string; path: string[]; samples: number
}
interface Scenario { parallel: number; slip?: string; extra?: number }
const worker = (r: PlanRow) => r.b.worker || r.n.worker
const live = (r: PlanRow) => ['ASSIGNED','QUEUED','RUNNING','CANCELLING'].includes(r.b.state ?? '')

// A conditional list schedule. Existing reservations are never preempted.
// Release each slot at its end event, then recompute the ready queue. A high
// priority descendant can therefore take the next slot ahead of waiting roots.
export function capacitySchedule(rows: PlanRow[], limit: number, scenario: Scenario, now: Date, history = new Map<string, number[]>()) {
  if (rows.some(r => r.restricted) || !Number.isInteger(scenario.parallel) || scenario.parallel < 1 || scenario.parallel > 16) return
  const slots = new Map<string, Slot>()
  const estimates = new Map<string, { days: number; samples: number }>()
  for (const { n, done } of rows) {
    const group = (history.get(capability(n)) ?? []).slice().sort((a,b) => a-b)
    const samples = !done && !n.days && group.length >= 2 ? group.length : 0
    const days = done ? 0 : samples ? Math.ceil((group[Math.floor(samples/2)]! + group[Math.floor((samples-1)/2)]!)/2) : n.days
    if (!done && !days) return
    estimates.set(n.id, { days, samples })
  }
  const placed = new Map<string, PlanRow>()
  const put = (r: PlanRow, start: number, cause: Slot | undefined, reason: string) => {
    const { days, samples } = estimates.get(r.n.id)!
    const end = start + days + (r.n.id === scenario.slip && !r.done ? scenario.extra ?? 0 : 0)
    const forecast = r.done ? '' : addDays(now, end - 1)
    const late = r.n.due && forecast > r.n.due ? (Date.parse(forecast) - Date.parse(r.n.due)) / millis : 0
    slots.set(r.n.id, { id:r.n.id, start, end, forecast, late, reason, samples, path:r.done ? [] : [...(cause?.path ?? []), r.n.id] })
    placed.set(r.n.id, r)
  }
  for (const r of rows) if (r.done || live(r) || r.review) put(r, 0, undefined, r.done ? '' : r.review ? '待评审' : '已占用名额')
  const pending = rows.filter(r => !placed.has(r.n.id)).sort((a,b) => b.n.priority - a.n.priority
    || (a.n.due || '9999-12-31').localeCompare(b.n.due || '9999-12-31'))
  let time = 0
  while (pending.length) {
    const active = [...placed.values()].filter(r => !r.done && !r.review && slots.get(r.n.id)!.end > time)
    const released = [...placed.values()].filter(r => !r.done && !r.review && slots.get(r.n.id)!.end === time)
    for (let i = 0; i < pending.length && active.length < scenario.parallel;) {
      const r = pending[i]!, id = worker(r)
      const deps = r.waiting.map(key => slots.get(key))
      const personal = limit > 0 && id.startsWith('user:')
      const busy = personal && active.filter(other => worker(other) === id).length >= limit
      if (busy || deps.some(d => !d || d.end > time)) { i++; continue }
      const predecessor = deps.find(d => d?.end === time)
      const priorLoad = personal ? [...released,...active].filter(other =>
        worker(other) === id && slots.get(other.n.id)!.start < time).length : 0
      const person = personal && priorLoad >= limit ? released.find(other => worker(other) === id) : undefined
      const prior = person ?? released[0]
      const cause = predecessor ?? (prior && slots.get(prior.n.id))
      const reason = !cause ? '' : predecessor ? '等待前置' : person ? '个人在办上限' : '计划并发上限'
      put(r, time, cause, reason && `${reason} · ${cause!.id}`)
      active.push(r); pending.splice(i, 1)
    }
    const next = [...slots.values()].reduce((t, s) => s.end > time ? Math.min(t, s.end) : t, Infinity)
    if (pending.length && !Number.isFinite(next)) return
    time = next
  }
  const longest = [...slots.values()].sort((a,b) => b.end - a.end)[0]
  const late = [...slots.values()].filter(s => s.late > 0)
  return { slots, days: longest?.end ?? 0, path: longest?.path ?? [], late }
}

// All active assignments keep their slot. The caller supplies the hypothetical
// capacity, including slots already in use. Dates represent visible work only.
interface Work { queued: boolean; project: string; due: string; priority: number; days?: number }
export function projectQueue<T extends Work>(tasks:T[], capacity:number) {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 100 ||
    tasks.some(t => !t.days || !Number.isSafeInteger(t.days) || t.days < 1 || t.days > 3650)) return
  const active = tasks.filter(t => !t.queued)
  if (active.length > capacity) return
  const freeAt = Array<number>(capacity).fill(0)
  const times = new Map<T, {start:number; end:number}>()
  active.forEach((task,i) => {
    freeAt[i] = task.days!
    times.set(task,{start:0,end:task.days!})
  })
  const turns = new Map<string,number>()
  const ordered = tasks.filter(t => t.queued).map(task => {
    const key = JSON.stringify([task.project, task.due, task.priority])
    const round = turns.get(key) ?? 0
    turns.set(key,round + 1)
    return {task,round}
  }).sort(({task:a,round:i},{task:b,round:j}) => b.priority - a.priority ||
    (a.due || '9999-99-99').localeCompare(b.due || '9999-99-99') || i-j)
  for (const {task} of ordered) {
    const start = Math.min(...freeAt)
    const end = start + task.days!
    freeAt[freeAt.indexOf(start)] = end
    times.set(task,{start,end})
  }
  return {times, days:Math.max(...freeAt)}
}
