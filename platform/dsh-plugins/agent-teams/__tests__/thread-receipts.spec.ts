import { expect, it, vi } from 'vitest'
import { createThreadDispatch } from '../src/thread-dispatch.ts'
import { ThreadRoundExecutionError, threadRoundRunId } from '../src/thread-runner.ts'
import type { ThreadRegistryLike } from '../src/thread-registry.ts'
import type { ThreadRow } from '../src/thread.ts'

const thread: ThreadRow = {
  id: 't', realm: 'realm', project_id: 'project', node_id: 'node', task_id: 'task',
  coordinator_session_ref: 'parent', session_ref: 'session', workspace: 'thread/t/',
  state: 'idle', created_at: 'now', updated_at: 'now',
}
const id = threadRoundRunId(thread.id, {task_id: 'task', attempt: 1}, thread.realm)
const claim = {
  id, thread_id: thread.id, node_id: thread.node_id, realm: thread.realm, attempt: 1,
  task_id: thread.task_id, owner_user_id: 'u', coordinator_session_ref: 'parent',
  claim_token: 'a'.repeat(64), prompt: 'execute', summary: '', state: 'claimed',
}
const completed = {run_id: id, state: 'completed', summary: 'saved result'}

async function simulate(mode: string, failure?: Error) {
  const notices: unknown[] = [], sent: typeof completed[] = []
  const start = vi.fn(async () => {
    if (failure) throw failure
    return {runId: id, summary: completed.summary}
  })
  let reads = 0
  const dispatch = createThreadDispatch({
    baseUrl: 'https://unit.invalid', token: 'test', realm: 'realm', userId: 'u', nodeId: 'node',
    registry: {get: async () => {
      if (mode === 'registryOffline') throw Error('offline')
      return thread
    }} as ThreadRegistryLike,
    authorize: vi.fn(), warn: reason => notices.push(reason), local: {start},
    fetch: async (url, init) => {
      if (String(url).endsWith('/claim')) return Response.json({command: claim})
      if (init?.method === 'GET') {
        reads++
        if (mode === 'readOffline') throw Error('offline')
        if (mode === 'wrongAttempt') return Response.json({...claim, attempt: 2})
        if (mode === 'afterWrite' || mode === 'badAck') return Response.json({...claim, ...completed})
        return Response.json(claim)
      }
      const result = JSON.parse(String(init?.body))
      sent.push(result)
      if (mode === 'badAck' || mode === 'badRetryAck') return Response.json({...claim, ...result, run_id: 'other'})
      if (mode === 'persistent' || (mode !== 'ok' && sent.length === 1)) throw Error('response lost')
      return Response.json({...claim, ...result})
    },
  })
  await dispatch.tick()
  await dispatch.close()
  return {starts: start.mock.calls.length, reads, sent, notices}
}

it('transmits the saved successful receipt once on the happy path', async () => {
  expect(await simulate('ok')).toMatchObject({starts: 1, reads: 0, sent: [completed], notices: []})
})

it.each(['badAck', 'badRetryAck'])('checks the exact receipt even on HTTP success: %s', async mode => {
  const result = await simulate(mode)
  const count = mode === 'badAck' ? 1 : 2
  expect(result.starts).toBe(1)
  expect(result.reads).toBe(1)
  expect(result.sent).toHaveLength(count)
  expect(result.notices).toHaveLength(count)
  for (const notice of result.notices) expect(String(notice)).toContain('acknowledged a different receipt')
  for (const sent of result.sent) expect(sent).toMatchObject(completed)
})

it.each(['beforeWrite', 'persistent'])('reconciles %s then retries only the original receipt once', async mode => {
  const result = await simulate(mode)
  expect(result).toMatchObject({starts: 1, reads: 1, sent: [completed, completed]})
  expect(result.sent[0]).toEqual(result.sent[1])
})

it.each(['afterWrite', 'wrongAttempt', 'readOffline'])('never sends the opposite outcome or retries unsafely on %s', async mode => {
  expect(await simulate(mode)).toMatchObject({starts: 1, reads: 1, sent: [completed]})
})

it.each(['cancelled', 'failed'] as const)('maps %s with its durable receipt only', async state => {
  const failure = new ThreadRoundExecutionError({runId: id, state, summary: 'saved failure'})
  expect(await simulate('ok', failure)).toMatchObject({
    starts: 1, sent: [{run_id: id, state: 'failed', summary: 'saved failure'}],
  })
})

it.each([
  Error('admission response lost'),
  new ThreadRoundExecutionError({runId: id, state: 'uncertain', summary: ''}),
  new ThreadRoundExecutionError({runId: id, state: 'failed', cleanupPending: true, summary: ''}),
  new ThreadRoundExecutionError({runId: 'wrong', state: 'failed', summary: ''}),
])('keeps an ambiguous outcome pending without publishing failure for %s', async failure => {
  expect(await simulate('ok', failure)).toMatchObject({starts: 1, sent: []})
})

it('does not release or retry an uncertain claim after registry failure', async () => {
  expect(await simulate('registryOffline')).toMatchObject({starts: 0, sent: []})
})
