import type { ChildResultBody } from '../../../shared/seam-contracts/subagent-host.ts'
import { getPlacement, postTerminalState, terminalStateOf, type PlacementIdentity } from './client.ts'

type Identity = PlacementIdentity & { attempt: number; nodeId: string }

/** Unknown connectivity is not a terminal outcome. Only the exact durable
 * assignment, or a newer attempt proving supersession, can settle a run. */
export async function schedulerOutcome(identity: Identity, receipt?: ChildResultBody): Promise<ChildResultBody | undefined> {
  const placement = await getPlacement(identity)
  if (placement.task_id !== identity.childId || placement.realm !== identity.realm
    || !Number.isSafeInteger(placement.attempt) || Number(placement.attempt) < identity.attempt) return undefined
  const failed = (code: string, message: string): ChildResultBody => ({ runId: identity.childId, ok: false, code, message })
  if (Number(placement.attempt) > identity.attempt) return failed('REMOTE_RUN_SUPERSEDED', 'A newer Scheduler attempt superseded this remote execution; it was not replayed by this parent.')
  if (placement.node_id !== identity.nodeId) {
    // Migration first unassigns the same attempt; it is already fenced out.
    if (placement.state === 'PENDING' && placement.node_id === '') return failed('REMOTE_RUN_SUPERSEDED', 'Scheduler moved this execution back to its queue; the original run is no longer assigned.')
    return undefined
  }
  const state = String(placement.state)
  if (receipt && terminalStateOf(receipt) === state) return receipt
  if (state === 'ABORTED') return { runId: identity.childId, ok: true, output: [], stopReason: 'aborted' }
  if (state === 'FAILED' || state === 'LOST') return failed('REMOTE_EXECUTION_LOST', 'Scheduler ended this execution without a matching committed result; inspect its durable task history.')
  if (state === 'COMPLETED') return failed('REMOTE_RESULT_MISSING', 'Scheduler completed this execution but its matching result receipt is unavailable.')
  return undefined
}

/** Preserve the host's immutable receipt, but do not let a late receipt revive
 * an attempt that Scheduler already failed, cancelled or superseded. */
export async function confirmRemoteReceipt(identity: Identity, body: ChildResultBody): Promise<ChildResultBody> {
  try {
    await postTerminalState({ ...identity, state: terminalStateOf(body) })
    return body
  } catch (error) {
    const authoritative = await schedulerOutcome(identity, body)
    if (authoritative) return authoritative
    throw error
  }
}
