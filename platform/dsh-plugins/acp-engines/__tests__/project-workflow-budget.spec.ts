import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseWorkflowPolicy, parseWorkflowUsage, WorkflowBudget, workflowBudgetError,
  type WorkflowPolicy, type WorkflowUsage } from '../src/project-workflow-budget.ts'

const run = (policy: WorkflowPolicy = {}): { policy: WorkflowPolicy; usage?: WorkflowUsage } => ({ policy })
const signal = () => new AbortController().signal
const clock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
afterEach(() => { vi.useRealTimers() })

describe('workflow policy and receipts', () => {
  it('validates boundaries and requires explicit opt-in for automated rework', () => {
    expect(parseWorkflowPolicy(undefined)).toEqual({ maxReworks: 2 })
    expect(parseWorkflowPolicy({ maxReworks: 0, maxTokens: 1, maxDurationMs: 1000 }).maxReworks).toBe(0)
    const configured = { maxReworks: 5, maxDurationMs: 86_400_000, maxTokens: 1e9, strictEvidence: true, autoRework: true }
    expect(parseWorkflowPolicy(configured)).toEqual(configured)
    for (const value of [null, [], { maxToken: 5 }, { maxTokens: 0 }, { maxTokens: 1e9 + 1 }, { maxTokens: NaN },
      { maxDurationMs: 999 }, { maxDurationMs: 86_400_001 }, { maxDurationMs: '1000' }, { maxReworks: -1 },
      { maxReworks: 6 }, { maxReworks: 2.5 }, { strictEvidence: 'true' }, { autoRework: 1 },
      { autoRework: true, strictEvidence: true }, { autoRework: true, maxReworks: 2 }, { ...configured, maxReworks: 0 }]) {
      expect(() => parseWorkflowPolicy(value)).toThrow()
    }
  })

  it('separates token and cost coverage, retaining explicitly reported zeros and safe role keys', () => {
    const state = run()
    const budget = new WorkflowBudget(state, signal())
    budget.record('__proto__', { totalTokens: 0, costUsd: 0 })
    budget.record('constructor', { totalTokens: 5, inputTokens: 7, costUsd: 0.25 })
    budget.record('constructor', { totalTokens: 12, costUsd: -1 })
    budget.record('review')
    budget.checkpoint()
    budget.close()
    const usage = parseWorkflowUsage(JSON.parse(JSON.stringify(state.usage)))
    expect(usage).toEqual(state.usage)
    expect(usage).toMatchObject({ turns: 4, totalTokens: 12, costUsd: 0.25, priced: 2, unmetered: 2 })
    expect(usage.byRole['__proto__']).toEqual({ turns: 1, totalTokens: 0, costUsd: 0, priced: 1, unmetered: 0 })
    expect(usage.byRole['constructor']).toMatchObject({ turns: 2, totalTokens: 12, unmetered: 1, priced: 1 })
    usage.byRole.review.turns++
    expect(state.usage!.byRole.review.turns).toBe(1)
  })

  it('rejects corrupted counters, stale totals, unsafe amounts and malformed per-role rows', () => {
    const state = run()
    const budget = new WorkflowBudget(state, signal())
    budget.record('r', { totalTokens: 9, costUsd: 0.25 })
    budget.close()
    const usage = state.usage!
    expect(parseWorkflowUsage(structuredClone(usage))).toEqual(usage)
    for (const patch of [{ elapsedMs: -1 }, { turns: 2 }, { priced: 0 }, { totalTokens: 8 }, { costUsd: 0.251 },
      { unmetered: 2 }, { costUsd: Infinity }, { elapsedMs: 0.1 }, { turns: 2 ** 53 }, { unknown: 1 },
      { byRole: [] }, { byRole: { '': usage.byRole.r } }, { byRole: { r: { ...usage.byRole.r, priced: -1 } } }]) {
      expect(() => parseWorkflowUsage({ ...usage, ...patch })).toThrow()
    }
  })
})

describe('workflow budget enforcement', () => {
  it('counts overlapping turns once in wall time, excluding idle time between operations', async () => {
    clock()
    const state = run({ maxDurationMs: 1000 })
    const budget = new WorkflowBudget(state, signal())
    const first = budget.turn('a', async report => { await new Promise(resolve => setTimeout(resolve, 300)); report({ totalTokens: 4 }) })
    const second = budget.turn('b', async report => { await new Promise(resolve => setTimeout(resolve, 600)); report({ totalTokens: 8 }) })
    await vi.advanceTimersByTimeAsync(600)
    await Promise.all([first, second])
    budget.close()
    expect(state.usage).toMatchObject({ elapsedMs: 600, turns: 2, totalTokens: 12 })
    vi.advanceTimersByTime(100_000)
    budget.close()
    expect(budget.signal.aborted).toBe(false)
    const next = new WorkflowBudget(state, signal())
    vi.advanceTimersByTime(399)
    next.checkpoint()
    expect(state.usage!.elapsedMs).toBe(999)
    vi.advanceTimersByTime(1)
    expect(next.signal.aborted).toBe(true)
    expect(() => next.checkpoint()).toThrow(/时长/)
    expect(next.error).toBe(workflowBudgetError(state))
    next.close()
    const restart = new WorkflowBudget(state, signal())
    expect(restart.signal.aborted).toBe(true)
    restart.close()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('propagates parent cancellation without reporting a timeout or leaking timers', () => {
    clock()
    const parent = new AbortController()
    const budget = new WorkflowBudget(run({ maxDurationMs: 1000 }), parent.signal)
    parent.abort(new Error('取消执行'))
    vi.advanceTimersByTime(1000)
    expect(() => budget.checkpoint()).toThrow(/取消/)
    expect(budget.error).toBeUndefined()
    budget.close()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('accounts for a late response but rejects success once the clock expired', async () => {
    clock()
    const state = run({ maxDurationMs: 1000 })
    const budget = new WorkflowBudget(state, signal())
    await expect(budget.turn('dev', async report => {
      vi.advanceTimersByTime(1050)
      report({ totalTokens: 3 })
    })).rejects.toThrow(/时长/)
    budget.close()
    expect(parseWorkflowUsage(state.usage)).toMatchObject({ turns: 1, totalTokens: 3, elapsedMs: 1050 })
  })

  it('saves reservations before dispatch, accounting for late receipts even when a concurrent turn reaches the cap', async () => {
    const state = run({ maxTokens: 10 })
    const budget = new WorkflowBudget(state, signal())
    const receipts: WorkflowUsage[] = []
    const save = () => receipts.push(parseWorkflowUsage(state.usage))
    let finish!: () => void
    const pending = budget.turn('dev', async report => {
      expect(receipts[0].unmetered).toBe(1)
      await new Promise<void>(resolve => { finish = resolve })
      report({ totalTokens: 3, costUsd: 0.1 })
    }, save)
    const restart = new WorkflowBudget({ ...state, usage: receipts[0] }, signal())
    expect(() => restart.checkpoint()).toThrow(/未上报/)
    restart.close()
    await budget.turn('dev', async report => report({ totalTokens: 10, costUsd: 0.2 }), save)
    expect(budget.error).toBeUndefined()
    const dispatch = vi.fn()
    await expect(budget.turn('review', dispatch)).rejects.toThrow(/Token 预算/)
    expect(dispatch).not.toHaveBeenCalled()
    expect(budget.signal.aborted).toBe(false)
    finish()
    await pending
    budget.close()
    expect(budget.error).toBe(workflowBudgetError(state))
    expect(receipts.at(-1)).toMatchObject({ turns: 2, unmetered: 0, priced: 2, totalTokens: 13 })
    expect(receipts.at(-1)!.costUsd).toBeCloseTo(0.3)
  })

  it('keeps failed receipts and blocks unmetered work only when a token budget applies', async () => {
    const state = run({ maxTokens: 12 })
    const budget = new WorkflowBudget(state, signal())
    await expect(budget.turn('a', async report => { report({ totalTokens: 7 }); throw new Error('failed') })).rejects.toThrow('failed')
    await budget.turn('b', async report => report({ costUsd: 1 }))
    expect(() => budget.checkpoint()).toThrow(/未上报/)
    budget.close()
    expect(state.usage).toMatchObject({ turns: 2, unmetered: 1, totalTokens: 7, costUsd: 1, priced: 1 })
    const next = new WorkflowBudget({ usage: state.usage }, signal())
    expect(() => next.checkpoint()).not.toThrow()
    next.close()
  })

  it('rolls back a failed initial save and never dispatches the reserved turn', async () => {
    const state = run()
    const budget = new WorkflowBudget(state, signal())
    const dispatch = vi.fn()
    await expect(budget.turn('dev', dispatch, () => { throw new Error('save') })).rejects.toThrow('save')
    expect(dispatch).not.toHaveBeenCalled()
    expect(parseWorkflowUsage(state.usage)).toMatchObject({ turns: 0, unmetered: 0, byRole: {} })
    budget.close()
  })
})
