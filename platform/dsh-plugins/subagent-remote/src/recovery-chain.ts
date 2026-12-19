import type { ResolvedSubagentStartRequest, SubagentRun } from '@deepseek-ai/dsh-subagent'
import { randomUUID } from 'node:crypto'
import { handoffFromPrompt } from '../../../shared/seam-contracts/context-handoff.ts'
import { REMOTE_HANDOFF_EVENT, type HandoffNotice, type RemoteHandoff } from '../../../shared/seam-contracts/run-tree.ts'
import { HungSubagentError, RemoteSubagentError } from './error.ts'

export interface PlacedRun extends SubagentRun { readonly nodeId: string }
export interface Transfer {
  childId: string
  assigned(nodeId: string): void
  cleanupFailed(retry: () => Promise<void>): void
}

type Start = (transfer: Transfer, seed: unknown[], avoidNodes: string[]) => Promise<PlacedRun>

/**
 * One published DSH child can span several distinct scheduler assignments.
 * Clear ownership before every successor admission. A concurrent stop joins
 * that admission, including its durable cleanup, and never targets its predecessor.
 */
export function recoveryChain(first: PlacedRun, request: ResolvedSubagentStartRequest, cancel: AbortController, limit: number, start: Start) {
  let current: PlacedRun | undefined = first
  let admitting: Promise<PlacedRun> | undefined
  let retryCleanup: (() => Promise<void>) | undefined
  const steps: RemoteHandoff[] = []
  const update = (phase: RemoteHandoff['phase'], patch?: Partial<RemoteHandoff>) => {
    const step = steps.at(-1)
    if (!step) return
    Object.assign(step, patch, { phase, updatedAt: Date.now() })
    // Transport state and cancellation never depend on the inspector being installed.
    try {
      const ctx = request.parent.ctx as unknown as { emit(name: string, value: HandoffNotice): void }
      ctx.emit(REMOTE_HANDOFF_EVENT, { childSessionId: String(first.id), steps: steps.map(value => ({ ...value })) })
    } catch { /* diagnostics are optional */ }
  }
  const result = (async () => {
    while (current) {
      const prior: PlacedRun = current
      try {
        const value = await prior.result
        current = undefined
        update(value.stopReason === 'completed' ? 'completed' : value.stopReason === 'aborted' ? 'aborted' : 'failed')
        return value
      } catch (error) {
        current = undefined
        if (!(error instanceof HungSubagentError)) {
          update('lost')
          throw error
        }
        if (error.recovery.nodeId !== prior.nodeId || error.recovery.sourceSessionId !== String(prior.id)) {
          update('lost')
          throw new RemoteSubagentError('Checkpoint does not match its execution assignment', 'REMOTE_CHECKPOINT_MISMATCH')
        }
        update(steps.length >= limit ? 'limit' : 'hung')
        if (steps.length >= limit || !handoffFromPrompt(request.prompt)) throw error
        request.signal.throwIfAborted()
        const at = Date.now()
        const childId = randomUUID()
        steps.push({ fromRun: String(prior.id), fromNode: prior.nodeId, toRun: childId, startedAt: at,
          phase: 'placing', updatedAt: at, checkpointEvents: error.recovery.seed.length })
        const transfer: Transfer = {
          childId,
          assigned: toNode => update(request.signal.aborted ? 'stopping' : 'starting', { toNode }),
          cleanupFailed: retry => { retryCleanup = retry },
        }
        admitting = start(transfer, error.recovery.seed, steps.map(step => step.fromNode))
        update('placing')
        try {
          current = await admitting
          update(request.signal.aborted ? 'stopping' : 'running', { acceptedAt: Date.now() })
        } catch (cause) {
          update(retryCleanup ? 'stop_unknown' : request.signal.aborted ? 'stop_pending' : 'setup_failed')
          throw cause
        } finally { admitting = undefined }
      }
    }
    throw new RemoteSubagentError('Missing remote execution', 'REMOTE_RUN_NOT_RECOVERABLE')
  })()
  void result.catch(() => {})

  return { result, stop: async () => {
    const pending = admitting
    cancel.abort()
    if (pending || current || retryCleanup) update('stopping')
    if (pending) await pending.catch(() => {}) // original admission error belongs to result
    if (retryCleanup) {
      // The first cleanup did not confirm durable cancellation. Report that
      // ambiguity to the caller and allow a later dispose to resend exactly it.
      if (pending) {
        update('stop_unknown')
        throw new RemoteSubagentError('Successor cancellation could not be confirmed', 'REMOTE_CANCEL_UNKNOWN')
      }
      try { await retryCleanup() } catch (error) { update('stop_unknown'); throw error }
      retryCleanup = undefined
      update('stop_pending')
      return
    }
    const owned = current
    if (!owned) return
    try {
      await owned.dispose()
      if (current === owned) update('stop_pending')
    } catch (error) {
      if (current === owned) update('stop_unknown')
      throw error
    }
  } }
}
