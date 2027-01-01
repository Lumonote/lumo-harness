import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProjectWorkflowRunner } from '../src/project-workflow-runner.ts'
import type { WorkflowPolicy } from '../src/project-workflow-budget.ts'
import type { RoleRoom } from '../src/role-room-model.ts'
import { RoleRoomStore } from '../src/role-room-store.ts'
import type { RoomEngine } from '../src/role-room-turn.ts'
import type { TurnMetrics } from '../src/turn-metrics.ts'

const cleanup: string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Only the engine is simulated. Exercise the production Git worktrees, prompt events,
 * runner, checks and room store, reopening the on-disk state after every action. */
async function fixture(policy: WorkflowPolicy, metrics: (TurnMetrics | undefined | 'timeout')[]) {
  const root = mkdtempSync(join(tmpdir(), 'lumo-flow-limits-'))
  cleanup.push(root)
  const cwd = join(root, 'project'), file = join(root, 'rooms.json')
  mkdirSync(cwd)
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  git('init', '-b', 'main'); git('config', 'user.name', 'Budget'); git('config', 'user.email', 'test@example.invalid')
  git('commit', '--allow-empty', '-m', 'initial')
  const room: RoleRoom = {
    realm: 'local', userId: 'developer', id: 'team', name: 'Project', cwd, coordinatorId: 'review',
    createdAt: new Date().toISOString(), turns: [], roles: [
      { id: 'dev', name: 'Dev', instruction: 'Implement', engineId: 'dev-engine', capabilities: ['backend'] },
      { id: 'review', name: 'Review', instruction: 'Review', engineId: 'review-engine', capabilities: ['planning', 'review'] },
    ],
  }
  const tasks = [{ id: 'one', title: 'Create file', instruction: 'Write result.txt', dependsOn: [],
    capabilities: ['backend'], acceptanceCriteria: ['result.txt exists'] }]
  const prompts: string[] = [], directories = new Map<string, string>()
  const observers = new Map<string, Parameters<RoomEngine['subscribe']>[3]>()
  const cancel = vi.fn()
  const host = {
    probeStatic: () => room.roles.map(role => ({ id: role.engineId, available: true })),
    createSession: async ({ cwd }: { cwd: string }) => {
      const id = randomUUID(); directories.set(id, cwd); return { id }
    },
    subscribe: (id: string, _scope: unknown, _after: number, emit: Parameters<RoomEngine['subscribe']>[3]) => {
      observers.set(id, emit); return () => observers.delete(id)
    },
    get: () => ({ state: 'idle' }), cancel,
    prompt: (sessionId: string, _scope: unknown, text: string) => {
      const reported = metrics[prompts.length]
      prompts.push(text)
      if (reported === 'timeout') {
        vi.advanceTimersByTime(policy.maxDurationMs!)
        return { ok: true }
      }
      const emit = observers.get(sessionId)!, at = new Date().toISOString()
      let reply: string
      if (text.includes('独立评审成员')) reply = JSON.stringify({ verdict: 'approved', summary: 'Verified file', findings: [] })
      else if (text.includes('本任务：')) {
        writeFileSync(join(directories.get(sessionId)!, 'result.txt'), 'ok')
        reply = 'Wrote result.txt'
      } else reply = JSON.stringify({ tasks })
      emit(1, { type: 'message.chunk', role: 'agent', sessionId, at, text: reply })
      emit(2, { type: 'turn.ended', stopReason: 'end_turn', sessionId, at, ...(reported && { metrics: reported }) })
      return { ok: true }
    },
  } as unknown as RoomEngine
  const input = { id: randomUUID(), goal: 'Create a result', reviewerId: 'review', policy, tasks,
    checks: [{ id: 'file', command: process.execPath, args: ['-e', "require('node:fs').accessSync('result.txt')"] }] }
  const initial = await new ProjectWorkflowRunner(host).prepare(room, input)
  new RoleRoomStore(file).put({ ...room, workflows: [initial] })
  const reload = () => new RoleRoomStore(file).get(room.id)!.workflows![0]!
  const perform = async (action: 'suggest' | 'run' | 'merge') => {
    const store = new RoleRoomStore(file), run = reload()
    const save = () => store.put({ ...room, workflows: [run] })
    await new ProjectWorkflowRunner(host).perform(room, run, action, save, new AbortController().signal)
    return reload()
  }
  return { perform, prompts, cancel, cwd }
}

describe('project workflow limits across real runner operations', { timeout: 45_000 }, () => {
  it('charges planning and implementation across reloads and stops before the next review on overshoot', async () => {
    const f = await fixture({ maxTokens: 10 }, [{ totalTokens: 4, costUsd: 0.1 }, { totalTokens: 7, costUsd: 0.2 }])
    const draft = await f.perform('suggest')
    expect(draft.error).toBeUndefined()
    expect(draft.usage).toMatchObject({ turns: 1, totalTokens: 4, priced: 1, byRole: { review: { totalTokens: 4 } } })
    const failed = await f.perform('run')
    expect(failed.error).toMatch(/Token.*预算/)
    expect(failed.state).toBe('failed')
    expect(failed.usage).toMatchObject({ turns: 2, totalTokens: 11, unmetered: 0, priced: 2,
      byRole: { review: { totalTokens: 4 }, dev: { totalTokens: 7 } } })
    expect(failed.usage!.elapsedMs).toBeGreaterThan(draft.usage!.elapsedMs)
    expect(failed.usage!.costUsd).toBeCloseTo(0.3)
    expect((await f.perform('run')).usage!.turns).toBe(2)
    expect(f.prompts).toHaveLength(2)
  })

  it('blocks further dispatch on a missing token receipt without dropping the price', async () => {
    const f = await fixture({ maxTokens: 100 }, [{ costUsd: 0.3 }])
    const failed = await f.perform('run')
    expect(failed.error).toMatch(/未上报/)
    expect(failed.usage).toMatchObject({ turns: 1, totalTokens: 0, unmetered: 1, priced: 1, costUsd: 0.3 })
    expect(f.prompts).toHaveLength(1)
  })

  it('allows a final review at the exact token cap and preserves evidence for explicit merge', async () => {
    const f = await fixture({ maxTokens: 10 }, [{ totalTokens: 6 }, { totalTokens: 4 }])
    const ready = await f.perform('run')
    expect(ready.error).toBeUndefined()
    expect(ready.state).toBe('ready')
    expect(ready.usage).toMatchObject({ totalTokens: 10, turns: 2, priced: 0, unmetered: 0 })
    const merged = await f.perform('merge')
    expect(merged.state).toBe('merged')
    expect(merged.usage).toEqual(ready.usage)
    expect(readFileSync(join(f.cwd, 'result.txt'), 'utf8')).toBe('ok')
    expect(f.prompts).toHaveLength(2)
  })

  it('cancels an in-flight engine at the duration limit and persists the reason on restart', async () => {
    const f = await fixture({ maxDurationMs: 1000 }, ['timeout'])
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const failed = await f.perform('run')
    expect(f.cancel).toHaveBeenCalledOnce()
    expect(failed.error).toMatch(/时长/)
    expect(failed.state).toBe('failed')
    expect(failed.usage).toMatchObject({ elapsedMs: 1000, turns: 1, unmetered: 1 })
    expect((await f.perform('run')).error).toMatch(/时长/)
    expect(f.prompts).toHaveLength(1)
  })
})
