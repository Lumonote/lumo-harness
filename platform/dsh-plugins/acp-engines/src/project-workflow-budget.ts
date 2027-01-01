import { readTurnMetrics, type TurnMetrics } from './turn-metrics.ts'

export interface WorkflowPolicy {
  maxReworks?: number; maxTokens?: number; maxDurationMs?: number
  strictEvidence?: boolean; autoRework?: boolean
}
interface RoleUsage { turns: number; unmetered: number; totalTokens: number; costUsd: number; priced: number }
export interface WorkflowUsage extends RoleUsage { elapsedMs: number; byRole: Record<string, RoleUsage> }
type BudgetRun = { policy?: WorkflowPolicy; usage?: WorkflowUsage }

const integer = (n: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max
function fields(value: unknown, allowed?: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    || (allowed && Object.keys(value).some(k => !allowed.includes(k)))) throw new Error('项目流程预算字段无效')
  return value as Record<string, unknown>
}

export function parseWorkflowPolicy(value: unknown = {}): WorkflowPolicy {
  const { maxReworks, maxTokens, maxDurationMs, strictEvidence, autoRework } =
    fields(value, ['maxReworks', 'maxTokens', 'maxDurationMs', 'strictEvidence', 'autoRework'])
  if (maxReworks !== undefined && !integer(maxReworks, 0, 5)) throw new Error('返工上限应为 0–5 次')
  if (maxTokens !== undefined && !integer(maxTokens, 1, 1_000_000_000)) throw new Error('Token 预算应为 1–10 亿的整数')
  if (maxDurationMs !== undefined && !integer(maxDurationMs, 1000, 86_400_000)) throw new Error('运行时长预算应为 1 秒至 24 小时的整数毫秒数')
  if ((strictEvidence !== undefined && typeof strictEvidence !== 'boolean') || (autoRework !== undefined && typeof autoRework !== 'boolean'))
    throw new Error('严格验收和自动返工开关无效')
  if (autoRework && (!maxReworks || !strictEvidence)) throw new Error('自动返工需开启严格验收并明确设置正数返工上限')
  return { maxReworks: maxReworks ?? 2, ...(maxTokens !== undefined && { maxTokens }), ...(maxDurationMs !== undefined && { maxDurationMs }),
    ...(strictEvidence !== undefined && { strictEvidence }), ...(autoRework !== undefined && { autoRework }) }
}

const empty = (): RoleUsage => ({ turns: 0, unmetered: 0, totalTokens: 0, costUsd: 0, priced: 0 })
const counts = Object.keys(empty())
function readCounts({ turns, unmetered, totalTokens, costUsd, priced }: Record<string, unknown>): RoleUsage {
  if (!integer(turns) || !integer(unmetered, 0, turns) || !integer(priced, 0, turns) || !integer(totalTokens)
    || (unmetered === turns && totalTokens !== 0) || typeof costUsd !== 'number' || !(costUsd >= 0 && costUsd <= Number.MAX_SAFE_INTEGER)
    || (!priced && costUsd !== 0)) throw new Error('项目流程用量无效')
  return { turns, unmetered, totalTokens, costUsd, priced }
}
function assertRole(id: string) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(id)) throw new Error('项目流程用量角色无效')
}
/** Validate both levels on restore so a stale aggregate cannot silently relax a budget. */
export function parseWorkflowUsage(value: unknown): WorkflowUsage {
  const data = fields(value, [...counts, 'elapsedMs', 'byRole'])
  const total = readCounts(data)
  const sums = empty()
  const byRole = Object.fromEntries(Object.entries(fields(data.byRole)).map(([id, row]) => {
    assertRole(id)
    const role = readCounts(fields(row, counts))
    if (!role.turns) throw new Error('项目流程角色用量无效')
    sums.turns += role.turns; sums.unmetered += role.unmetered; sums.priced += role.priced
    sums.totalTokens += role.totalTokens; sums.costUsd += role.costUsd
    return [id, role]
  }))
  if (!integer(data.elapsedMs) || total.turns !== sums.turns || total.unmetered !== sums.unmetered || total.priced !== sums.priced
    || total.totalTokens !== sums.totalTokens || Math.abs(total.costUsd - sums.costUsd) > 1e-10 * Math.max(sums.costUsd, total.costUsd))
    throw new Error('项目流程累计用量与分角色用量不一致')
  return { ...total, elapsedMs: data.elapsedMs, byRole }
}

const timeout = '项目流程运行时长预算已耗尽'
/** On disk, any unfinished turn is unmetered. Only the live runner knows which callbacks are still pending. */
export function workflowBudgetError({ policy, usage }: BudgetRun, pending = 0): string | undefined {
  if (!usage || !policy) return
  if (policy.maxDurationMs !== undefined && usage.elapsedMs >= policy.maxDurationMs) return timeout
  if (policy.maxTokens !== undefined) {
    if (usage.totalTokens >= policy.maxTokens) return '项目流程 Token 预算已耗尽'
    if (usage.unmetered > pending) return '存在未上报 Token 用量的轮次，无法确认剩余预算，已停止派发'
  }
}

/** One clock per active operation. Waiting for the user and time between restarts are excluded. */
export class WorkflowBudget {
  readonly signal: AbortSignal
  private readonly deadline = new AbortController()
  private readonly started = performance.now()
  private readonly previous: number
  private readonly policy: WorkflowPolicy
  private readonly usage: WorkflowUsage
  private timer?: ReturnType<typeof setTimeout>
  private pending = 0
  private closed = false
  private failure?: string

  constructor(run: BudgetRun, parent: AbortSignal) {
    this.signal = AbortSignal.any([parent, this.deadline.signal])
    this.policy = parseWorkflowPolicy(run.policy)
    this.usage = run.usage = run.usage === undefined ? { ...empty(), byRole: {}, elapsedMs: 0 } : parseWorkflowUsage(run.usage)
    this.previous = this.usage.elapsedMs
    if (this.policy.maxDurationMs !== undefined && !parent.aborted) {
      const remaining = this.policy.maxDurationMs - this.previous
      if (remaining <= 0) this.expire()
      else {
        this.timer = setTimeout(() => this.expire(), remaining)
        // The same module is typechecked by the browser plugin (numeric timers).
        if (typeof this.timer === 'object') (this.timer as { unref?: () => void }).unref?.()
      }
    }
  }

  get error() { return this.failure }
  private expire() {
    if (this.closed || this.signal.aborted) return
    this.usage.elapsedMs = Math.max(this.usage.elapsedMs, this.policy.maxDurationMs!)
    this.failure = timeout
    this.deadline.abort(new Error(timeout))
  }
  snapshot(): WorkflowUsage {
    if (!this.closed) {
      const elapsed = this.previous + Math.floor(performance.now() - this.started)
      this.usage.elapsedMs = Math.min(Number.MAX_SAFE_INTEGER, Math.max(this.usage.elapsedMs, elapsed))
      if (this.policy.maxDurationMs !== undefined && this.usage.elapsedMs >= this.policy.maxDurationMs) this.expire()
    }
    return this.usage
  }
  checkpoint(): void {
    if (this.closed) throw new Error('项目流程计量已结束')
    this.snapshot()
    this.signal.throwIfAborted()
    const reason = workflowBudgetError({ policy: this.policy, usage: this.usage }, this.pending)
    if (reason) { this.failure = reason; throw new Error(reason) }
  }

  private reserve(id: string): RoleUsage {
    assertRole(id)
    if (this.usage.turns >= Number.MAX_SAFE_INTEGER) throw new Error('项目流程轮次数已达上限')
    const roles = this.usage.byRole
    if (!Object.hasOwn(roles, id)) Object.defineProperty(roles, id, { value: empty(), enumerable: true, configurable: true })
    const role = roles[id]!
    this.usage.turns++; this.usage.unmetered++; role.turns++; role.unmetered++
    return role
  }
  private settle(role: RoleUsage, metrics?: TurnMetrics) {
    const { totalTokens, costUsd } = readTurnMetrics(metrics ?? {})
    const all = this.usage
    if (totalTokens !== undefined && Number.isSafeInteger(all.totalTokens + totalTokens)) {
      all.unmetered--; role.unmetered--; all.totalTokens += totalTokens; role.totalTokens += totalTokens
    }
    if (costUsd !== undefined && all.costUsd + costUsd <= Number.MAX_SAFE_INTEGER) {
      all.priced++; role.priced++; all.costUsd += costUsd; role.costUsd += costUsd
    }
    this.snapshot()
  }
  record(roleId: string, metrics?: TurnMetrics): void {
    this.settle(this.reserve(roleId), metrics)
  }

  /** Persist a conservative marker before dispatch. Settle even on failure or cancellation.
   * Token caps gate subsequent dispatches, never discard concurrently running receipts. */
  async turn<T>(roleId: string, invoke: (report: (metrics: TurnMetrics) => void) => Promise<T>, save?: () => void): Promise<T> {
    this.checkpoint()
    const role = this.reserve(roleId)
    this.pending++
    try { save?.(); this.checkpoint() } catch (error) {
      this.pending--; this.usage.turns--; this.usage.unmetered--; role.turns--; role.unmetered--
      if (!role.turns) delete this.usage.byRole[roleId]
      throw error
    }
    let receipt: TurnMetrics | undefined
    let result: T
    try { result = await invoke(metrics => { receipt = metrics }) }
    finally {
      this.pending--
      this.settle(role, receipt)
      save?.()
    }
    this.signal.throwIfAborted()
    return result
  }
  close(): void {
    if (this.closed) return
    clearTimeout(this.timer)
    this.snapshot()
    this.closed = true
  }
}
