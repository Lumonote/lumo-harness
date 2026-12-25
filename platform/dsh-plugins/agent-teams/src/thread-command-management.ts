import { randomUUID } from 'node:crypto'
import type { ThreadCommand, ThreadDispatchOptions } from './thread-dispatch.ts'
import { threadRoundRunId } from './thread-runner.ts'

type CommandScope = { realm: string; userId: string; projectId: string }
type CommandIdentity = CommandScope & { id: string; taskId: string }
export type ThreadAttentionInput = CommandScope & { after?: string }
export type ThreadReconcileInput = CommandIdentity
export type ThreadReauthorizeInput = CommandIdentity & { expectedExpiry: string; signal: AbortSignal }

export function validMeterSession(id: string, ref?: string): ref is string {
  const base = `thread-authority-${id}`
  return !!ref && (ref === base || (ref.startsWith(base + '-') &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(ref.slice(base.length + 1))))
}

/** Never expose the command prompt, coordinator, claim token or meter delegation to tools. */
export function commandNotice(command: ThreadCommand) {
  const { id, thread_id, task_id, attempt, state, event_id, wake_deadline, authorization_expires_at, waiting_reason } = command
  const pending = state === 'pending' || state === 'waiting'
  return {
    id, thread_id, task_id, attempt, state, event_id, wake_deadline, authorization_expires_at, waiting_reason,
    ...(pending && waiting_reason === 'waiting_authorization'
      ? { notice: '执行授权失效，请负责人核对任务后重新授权。收到唤醒事件不代表任务已执行。' }
      : pending && wake_deadline && authorization_expires_at && Date.parse(wake_deadline) > Date.parse(authorization_expires_at)
        ? { notice: '等待期限超过当前执行授权期限，若领取前授权失效，需负责人重新授权。' } : {}),
  }
}

/** Management is bound to the configured runtime and authenticated BFF.
 * No agent tool can renew its own grants or present a budget/parent identity. */
export function createThreadCommandManagement(
  options: ThreadDispatchOptions,
  call: (path: string, body?: unknown) => Promise<unknown>,
  parse: (raw: unknown) => ThreadCommand,
) {
  function assertScope(input: CommandScope) {
    if (!options.projectId || input.realm !== options.realm ||
        input.projectId !== options.projectId || input.userId !== options.userId) {
      throw new Error('Thread command access denied')
    }
  }
  function commandPath(input: CommandIdentity) {
    assertScope(input)
    if (!input.taskId?.trim() || !/^thread-[a-f0-9]{64}$/u.test(input.id)) throw new Error('Thread command access denied')
    return `/thread-command-attention/${encodeURIComponent(input.id)}`
  }
  return {
    async threadCommandAttention(input: ThreadAttentionInput) {
      assertScope(input)
      const query = new URLSearchParams({ project_id: input.projectId })
      if (input.after) query.set('after', input.after)
      return call(`/thread-command-attention?${query}`)
    },
    async reconcileThreadCommand(input: ThreadReconcileInput) {
      return call(`${commandPath(input)}/reconcile`, { project_id: input.projectId, task_id: input.taskId })
    },
    async reauthorizeScheduled({ id, realm, userId, projectId, taskId, expectedExpiry, signal }: ThreadReauthorizeInput): Promise<void> {
      signal.throwIfAborted()
      const path = commandPath({ id, realm, userId, projectId, taskId })
      const query = new URLSearchParams({ project_id: projectId, task_id: taskId })
      const c = parse(await call(`${path}?${query}`))
      const round = { task_id: taskId, attempt: c.attempt }
      if (id !== c.id || c.task_id !== taskId || id !== threadRoundRunId(c.thread_id, round, realm)
          || !c.metering_delegation || !validMeterSession(id, c.meter_session_ref)
          || !['waiting', 'pending'].includes(c.state) || c.waiting_reason !== 'waiting_authorization'
          || !expectedExpiry || !Number.isFinite(Date.parse(expectedExpiry)) || c.authorization_expires_at !== expectedExpiry) {
        throw new Error('Thread command authorization changed')
      }
      const thread = await options.registry.get(c.thread_id)
      const parent = options.liveParent?.(c.coordinator_session_ref)
      const scope = options.meterScope
      if (!parent || !scope?.delegatePending || !thread || thread.id !== c.thread_id || thread.realm !== realm ||
          thread.project_id !== projectId || thread.node_id !== c.node_id || thread.task_id !== taskId ||
          thread.coordinator_session_ref !== c.coordinator_session_ref) throw new Error('Thread command access denied')
      const input = { thread, round, parent, prompt: c.prompt, signal }
      signal.throwIfAborted()
      await options.authorize(input)
      signal.throwIfAborted()
      // A lost HTTP response can be retried by re-reading the command. The
      // meter returns the same pending successor if the mailbox write was lost.
      const grant = await scope.delegatePending(realm, c.coordinator_session_ref, `thread-authority-${id}-${randomUUID()}`, {
        id: c.metering_delegation, childSession: c.meter_session_ref, expiresAt: expectedExpiry,
      })
      if (grant.id === c.metering_delegation || grant.childSession === c.meter_session_ref ||
          !validMeterSession(id, grant.childSession) || !Number.isFinite(Date.parse(grant.expiresAt))) {
        throw new Error('Thread command authorization changed')
      }
      signal.throwIfAborted()
      await options.authorize(input)
      signal.throwIfAborted()
      const saved = parse(await call(`/thread-commands/${encodeURIComponent(id)}/reauthorize`, {
        previous_delegation: c.metering_delegation,
        metering_delegation: grant.id, meter_session_ref: grant.childSession,
        authorization_expires_at: grant.expiresAt,
      }))
      if (saved.id !== c.id || saved.attempt !== c.attempt || saved.task_id !== taskId ||
          saved.thread_id !== c.thread_id || saved.node_id !== c.node_id || saved.prompt !== c.prompt ||
          saved.coordinator_session_ref !== c.coordinator_session_ref || saved.metering_delegation !== grant.id ||
          saved.meter_session_ref !== grant.childSession ||
          Date.parse(saved.authorization_expires_at ?? '') !== Date.parse(grant.expiresAt)) {
        throw new Error('Thread command authorization changed')
      }
    },
  }
}
