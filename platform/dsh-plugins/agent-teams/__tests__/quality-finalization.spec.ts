import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { expect, it, vi } from 'vitest'
import { SessionMeterRegistry } from '../../../shared/seam-contracts/meter-attribution.ts'
import { runQualitySession } from '../src/quality-runner.ts'

it('waits for a pending authority poll before approving final session evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumo-quality-final-')), ctx = new Context()
  let poll!: () => void, rejectPoll!: (reason: unknown) => void
  let activePoll = false, finalRead = false
  const nativeInterval = globalThis.setInterval
  const timer = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, delay: number, ...args: unknown[]) => {
    if (delay === 1000) { poll = fn; return nativeInterval(() => {}, 100000) }
    return nativeInterval(fn, delay, ...args)
  }) as typeof setInterval)
  try {
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    await ctx.plugin(AgentLoop, { agents: [] })
    ctx.llm.registerAdapter(['race'], new (class extends LlmAdapter {
      override async *stream(): AsyncIterable<StreamChunk> {
        activePoll = true; poll()
        yield { type: 'text-delta', index: 0, text: 'result' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        finalRead = true
      }
    })())
    const receipt = await runQualitySession({ ctx, realm: 'r', userId: 'u', projectId: 'p', timeoutMs: 5000,
      meterScope: new SessionMeterRegistry(), meterEvidence: { read: async () => ({ complete: true, microusd: 5, refs: ['meter:race'] }) },
      authorize: async () => {
        if (activePoll) { activePoll = false; await new Promise<void>((_resolve, reject) => { rejectPoll = reject }); return }
        if (finalRead) { finalRead = false; queueMicrotask(() => rejectPoll(new Error('revoked while finalizing'))) }
      },
    }, { role: 'worker', provider: 'race', model: 'race', presetId: 'worker', presetRevision: 1, systemPrompt: 'role', skills: [] },
    'quality-pending-poll', 'task', new AbortController().signal)
    expect(receipt.completed).toBe(false)
  } finally { timer.mockRestore(); await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})
