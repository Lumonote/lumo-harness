// Launched by TestThreadDispatchNetworkFaults, once per process phase.
// Every registry, round and mailbox request uses the real HTTP clients.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionMeterRegistry } from '../../../shared/seam-contracts/meter-attribution.ts'
import { createThreadControl } from '../src/thread-control.ts'
import { createThreadDispatch } from '../src/thread-dispatch.ts'
import { createHttpThreadRegistry } from '../src/thread-registry.ts'
import { createLocalThreadRunner, threadRoundRunId } from '../src/thread-runner.ts'

const [, , phase = '', baseUrl = '', root = ''] = process.argv
assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/u)
assert.ok(phase === 'execute' || phase === 'read-first' || phase === 'recover')
assert.ok(root)
const scope = { realm: 'realm', userId: 'owner', projectId: 'project' }
const nodeId = 'node'
const token = 'loopback-test-only'
const registry = createHttpThreadRegistry({ ...scope, baseUrl, controlPlaneToken: token })
const thread = await registry.get('wire')
assert.ok(thread)
const round = { task_id: thread.task_id, attempt: 1 }
const id = threadRoundRunId(thread.id, round, scope.realm)
const input = { thread, round, prompt: 'one test turn', parent: { id: thread.coordinator_session_ref },
  signal: AbortSignal.timeout(15_000) }
const authorization = { ...scope, agentId: 'agent', presetRevision: 1, maxConcurrency: 1,
  provider: 'fixture', model: 'deterministic' }
const { store } = createThreadControl({ ...scope, baseUrl, token, registry,
  binding: { ...authorization, governanceUrl: baseUrl } })
const stats = { starts: 0, modelCalls: 0, warnings: 0, reason: '', state: '' }
const ctx = new Context()
try {
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['fixture'], new (class extends LlmAdapter {
    override async *stream(): AsyncIterable<StreamChunk> {
      stats.modelCalls++
      yield { type: 'text-delta', index: 0, text: 'saved deliverable' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })())
  const runner = createLocalThreadRunner({
    ctx, realm: scope.realm, nodeId, workspaceRoot: root, roundStore: store,
    meterScope: new SessionMeterRegistry(), persistence: ctx.sessionPersistence,
    async workspace(row) {
      const path = join(root, row.workspace)
      await mkdir(path, { recursive: true })
      return path
    },
    async authorize(request) {
      assert.equal(dispatch.authorizeClaim(request), true)
      return authorization
    },
  })
  const dispatch = createThreadDispatch({
    ...scope, nodeId, baseUrl, token, registry,
    async authorize(request) { assert.equal(request.thread.id, 'wire') },
    local: {
      async start(request) {
        stats.starts++
        const result = await runner.start(request)
        if (phase === 'read-first') {
          // A coordinator read wins the race after the round is durable but
          // before the dispatcher publishes its matching command receipt.
          const response = await fetch(baseUrl + '/thread-commands/' + id, {
            headers: { authorization: 'Bearer ' + token, 'x-lumo-realm': scope.realm, 'x-lumo-user': scope.userId },
            redirect: 'error', signal: AbortSignal.timeout(5000),
          })
          assert.equal(response.status, 200)
          const saved = await response.json() as { run_id: string; state: string; summary: string }
          assert.equal(saved.run_id, result.runId)
          assert.equal(saved.state, 'completed')
          assert.equal(saved.summary, result.summary)
        }
        return result
      },
    },
    warn(error) {
      stats.warnings++
      // An HTTP rejection or a setup failure must not pass as an injected disconnect.
      if (!(error instanceof TypeError && error.message === 'fetch failed')) throw error
    },
  })
  try {
    if (phase !== 'recover') {
      const queued = await dispatch.schedule(input, {
        key: 'ready', deadline: new Date(Date.now() + 60_000).toISOString(),
      })
      assert.equal(queued.id, id)
      assert.equal(queued.state, 'waiting')
      assert.equal((await dispatch.wake(id, 'ready', 'one-event')).state, 'pending')
      await dispatch.tick()
    } else {
      await dispatch.tick()
      const page = await dispatch.threadCommandAttention(scope) as {
        items: Array<{ id: string; reason: string; reconcile_available: boolean }>
      }
      const item = page.items.find(row => row.id === id)
      stats.reason = item?.reason ?? ''
      assert.equal(item?.reconcile_available ?? false, stats.reason === 'projection_pending')
      const command = { ...scope, id, taskId: thread.task_id }
      const saved = await dispatch.reconcileThreadCommand(command) as { id: string; state: string }
      assert.equal(saved.id, id)
      stats.state = saved.state
      assert.deepEqual(await dispatch.reconcileThreadCommand(command), saved)
    }
    await dispatch.tick()
  } finally {
    await dispatch.close()
  }
} finally {
  await ctx.fiber.dispose()
}
await writeFile(join(root, phase + '.json'), JSON.stringify(stats), { flag: 'wx' })
