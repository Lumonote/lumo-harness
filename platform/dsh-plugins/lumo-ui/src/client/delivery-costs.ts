import { executionID } from './chat-remote-api.ts'
import type { DeliveryItem } from './delivery-report.ts'
import type { PlanRow } from './project-plan.ts'

export const costSources = {
  trace: '任务与运行标记已核对', session: '独占会话', mixed: '运行标记及独占会话',
  shared_run: '多次运行共用会话，缺少本次运行的独立记录',
  shared_task: '跨任务共用会话，缺少本次运行的独立记录',
  no_session: '没有关联会话', unmetered: '暂无可归因的入账记录',
}
interface RunCost {
  run: string; attempt: number; worker: string; state: string; source: keyof typeof costSources
  usd: number | null; tokens: number | null
}
export interface DeliveryCosts {
  available: boolean; attempts: number; runs: RunCost[] | null
  usd: number | null; current_usd: number | null; retry_usd: number | null; failed_usd: number | null
  task_only_usd: number | null; tokens: number | null
}

const amount = (n: number | null) => n === null || (Number.isFinite(n) && n >= 0)
const count = (n: number | null) => n === null || (Number.isSafeInteger(n) && n >= 0)

// Do not use an inconsistent history for totals, worker comparison or export.
export function validCosts(item: DeliveryItem, seen: Set<string>) {
  const data = item.costs
  if (data === undefined) return true // pre-2.2
  if (!data || typeof data.available !== 'boolean') return false
  const values = [data.usd, data.current_usd, data.failed_usd, data.retry_usd, data.task_only_usd]
  if (!data.available) return data.runs === null && data.attempts === 0 && data.tokens === null && values.every(n => n === null)
  if (!values.every(amount) || !count(data.tokens) || !Number.isSafeInteger(data.attempts) || data.attempts < 1 || data.attempts > item.attempt
      || !Array.isArray(data.runs) || data.runs.length !== Math.min(data.attempts, 32)) return false
  const first = data.runs[0]
  if (first?.run !== item.run || first.attempt !== item.attempt || first.worker !== item.worker
      || first.state !== item.state || first.usd !== data.current_usd) return false
  let last = Infinity
  for (const r of data.runs) {
    if (!r || !executionID(r.run) || seen.has(r.run) || !executionID(r.worker) || !Number.isSafeInteger(r.attempt)
      || r.attempt <= 0 || r.attempt >= last || !amount(r.usd) || !count(r.tokens)
      || !['ASSIGNED', 'QUEUED', 'RUNNING', 'CANCELLING', 'COMPLETED', 'FAILED', 'CANCELLED', 'BLOCKED'].includes(r.state)
      || typeof r.source !== 'string' || !Object.hasOwn(costSources, r.source)
      || (r.usd !== null) !== ['trace', 'session', 'mixed'].includes(r.source)
      || (r.usd === null && r.tokens !== null)) return false
    seen.add(r.run)
    last = r.attempt
  }
  const all = data.runs.length === data.attempts
  const within = (parts: (number | null)[], total: number | null) => {
    const measured = parts.filter(n => n !== null)
    if (!measured.length) return total === null || !all
    if (total === null) return false
    const delta = measured.reduce((a, b) => a + b, 0) - total
    const tolerance = Math.max(1e-9, total * Number.EPSILON * 64)
    return all ? Math.abs(delta) <= tolerance : delta <= tolerance
  }
  return within([data.task_only_usd, ...data.runs.map(r => r.usd)], data.usd)
    && within(data.runs.filter(r => r.attempt > 1).map(r => r.usd), data.retry_usd)
    && within(data.runs.filter(r => r.state === 'FAILED').map(r => r.usd), data.failed_usd)
}

// Export and display the current authorized receipt. A missing ledger must
// clear a stale price from the plan, while old gateways still use bindings.
export function pricedRow(row: PlanRow, costs?: DeliveryCosts): PlanRow {
  if (!costs) return row
  const b = { ...row.b }
  delete b.cost; delete b.run_cost; delete b.retry_cost; delete b.failed_cost
  if (costs.usd !== null) b.cost = costs.usd
  if (costs.current_usd !== null) b.run_cost = costs.current_usd
  if (costs.retry_usd !== null) b.retry_cost = costs.retry_usd
  if (costs.failed_usd !== null) b.failed_cost = costs.failed_usd
  return { ...row, b }
}

function sum(values: (number | null)[]) {
  const known = values.filter(n => n !== null)
  if (!known.length) return null
  // usage_ledger.cost_usd uses six decimal places.
  const micros = known.reduce((n, v) => n + Math.round(v * 1e6), 0)
  return Number.isSafeInteger(micros) ? micros / 1e6 : known.reduce((n, v) => n + v, 0)
}

export function costAnalysis(input: { row: PlanRow; item: DeliveryItem | undefined }[]) {
  const visible = input.filter(t => t.row.b.task && !t.row.restricted && !t.row.b.restricted)
  const tasks = visible.map(({ row, item }) => {
    const c = item?.costs
    return { node: row.n.id, task: row.b.task!, title: row.n.title,
      usd: row.b.cost ?? null, tokens: c?.tokens ?? null, task_only_usd: c?.task_only_usd ?? null,
      attempts: c?.available ? c.attempts : item?.attempt ?? null,
      scope: c?.available ? 'history' : c ? 'unavailable' : 'legacy' }
  })
  const runs = visible.flatMap(({ row, item }) => {
    if (!item) return []
    const records = item.costs ? item.costs.runs ?? [] : [{ run: item.run, worker: item.worker, attempt: item.attempt,
      state: item.state, source: 'legacy' as const, usd: row.b.run_cost ?? null, tokens: null }]
    // Explicit projection: a future server extension must never leak into JSON.
    return records.map(({ run, worker, attempt, state, source, usd, tokens }) => ({
      node: row.n.id, task: item.task, run, worker, attempt, state, source, usd, tokens,
    }))
  })
  const workers = [...Map.groupBy(runs, r => r.worker)].map(([worker, group]) => ({
    worker, runs: group.length, measured: group.filter(r => r.usd !== null).length,
    usd: sum(group.map(r => r.usd)), tokens: sum(group.map(r => r.tokens)),
    failed_usd: sum(group.filter(r => r.state === 'FAILED').map(r => r.usd)),
    retry_usd: sum(group.filter(r => r.attempt > 1).map(r => r.usd)),
  })).sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1))
  return {
    usd: sum(tasks.map(t => t.usd)), measured_tasks: tasks.filter(t => t.usd !== null).length,
    measured_runs: runs.filter(r => r.usd !== null).length, task_only_usd: sum(tasks.map(t => t.task_only_usd)),
    truncated: tasks.some(t => t.scope === 'history' && t.attempts! > 32),
    tasks, runs, workers,
  }
}
export type CostAnalysis = ReturnType<typeof costAnalysis>
