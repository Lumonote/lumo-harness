import { expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { RuntimeResilience } from '../src/runtime-resilience.ts'
async function fixture(orphans: unknown[] | undefined = []) {
  let now = 1000
  const flush = vi.fn(async () => {}), orphan = vi.fn(async () => orphans)
  const storage = new Context()
  await storage.plugin(MemorySessionDataService)
  onTestFinished(async () => { await storage.fiber.dispose() })
  const session = await createUnpublishedSession(storage, { id: SessionId('s') })
  const ctx = { get: (name: string) => name === 'recovery' ? (orphans ? { orphans: orphan } : undefined) : { flush }, logger: { warn: vi.fn() } } as unknown as Context
  const agent = { id: 's', status: 'running', inbox: { nextTurn: [], nextStep: [] }, session, cancel: vi.fn(), whenIdle: vi.fn(async () => {}), steer: vi.fn() } as unknown as Agent
  const runtime = new RuntimeResilience(ctx, {}, () => now)
  runtime.created(agent)
  return { agent, runtime, flush, advance: () => { now += 1000 } }
}
it('checkpoints before cancellation, exempts sleeping agents, and resumes once', async () => {
  const f = await fixture()
  await f.runtime.suspend(); await f.runtime.suspend()
  expect(f.agent.cancel).toHaveBeenCalledExactlyOnceWith({ kind: 'hook', reason: 'power-suspend' }, { keepInbox: true })
  expect(f.agent.session.snapshotEvents()[0]).toMatchObject({ type: 'plugin:lumo/runtime-checkpoint', data: { reason: 'power-suspend', at: 1000 } })
  expect(f.runtime.snapshot()[0]?.state).toBe('suspended')
  await f.runtime.hung('s'); expect(f.runtime.isHung('s')).toBe(false)
  let resumed = false; void f.runtime.waitUntilResumed().then(() => { resumed = true })
  expect(resumed).toBe(false); f.advance(); await f.runtime.resume(); await f.runtime.resume()
  expect(resumed).toBe(true); expect(f.agent.steer).toHaveBeenCalledTimes(1)
  expect(f.runtime.snapshot()[0]?.lastActivity).toBe(2000)
})
it('keeps unknown external effects parked instead of automatically repeating them', async () => {
  const f = await fixture([{ toolName: 'post_order' }])
  await f.runtime.suspend(); await f.runtime.resume()
  expect(f.agent.steer).not.toHaveBeenCalled()
})
it('latches one hung cancellation and preserves its assignment in health', async () => {
  const f = await fixture(), assignment = { realm: 'r', taskId: 't', nodeId: 'n', attempt: 2 }
  f.runtime.bind('s', assignment)
  await f.runtime.hung('s'); await f.runtime.hung('s')
  expect(f.agent.cancel).toHaveBeenCalledTimes(1)
  expect(f.runtime.snapshot()[0]).toMatchObject({ state: 'hung', assignment })
})

it('coalesces concurrent wake notifications without duplicate checkpoints or prompts', async () => {
  const f = await fixture()
  await f.runtime.suspend()
  await Promise.all([f.runtime.resume(), f.runtime.resume(), f.runtime.resume()])
  expect(f.agent.steer).toHaveBeenCalledTimes(1)
  expect(f.agent.session.snapshotEvents().filter(event => event.type === 'plugin:lumo/runtime-checkpoint')).toHaveLength(2)
})
it('parks an interrupted tool when no recovery journal can establish its outcome', async () => {
  const f = await fixture(undefined)
  // Explicitly remove recovery: an absent journal is different from no orphans.
  const ctx = { get: () => undefined, logger: { warn: vi.fn() } } as unknown as Context
  const runtime = new RuntimeResilience(ctx)
  runtime.created(f.agent); runtime.toolStarted('s')
  await runtime.suspend(); runtime.toolFinished('s'); await runtime.resume()
  expect(f.agent.steer).not.toHaveBeenCalled()
})
