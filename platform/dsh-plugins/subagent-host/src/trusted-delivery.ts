import { createHash, randomUUID } from 'node:crypto'
import type { Context, Events } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { KNOWLEDGE_TOOL_NAMES } from '../../../shared/seam-contracts/knowledge.ts'
import type { GovernedExecution, GovernedResult } from './governed-dispatch.ts'
import type { RuntimeReportConfig } from './runtime-report.ts'
import { TASK_PROGRESS_TOOL } from './task-progress.ts'
type ToolDispatchExecution = Parameters<Events['tools/execute']>[0]
type ToolExecutionResult = Awaited<ReturnType<Events['tools/execute']>>

export interface TrustedDeliveryReceipt { contract_digest: string; effects_complete: boolean; execution_stopped?: boolean }
export interface AgentDeliveryContract {
  version: number; kind: string; realm: string; task_id: string; run_id: string; attempt: number
  worker_id: string; node_id: string; session_ref: string; responsible_user_id: string; reviewer_user_id: string
  input_digest: string; authorization_revision: string; capability_revision: string; capabilities: string[]
  intent: string; intent_contract?: unknown
  execution_context?: { engine: string; model: string; context_digest: string; capabilities: string[] }
}
export interface AgentDeliveryPreparation { contract: AgentDeliveryContract; contract_digest: string }
interface Effect { id: string; contract_digest: string; capability: string; request_digest: string; state: 'pending' | 'completed' | 'failed'; receipt_digest?: string; external_id?: string }
const HASH = /^[a-f0-9]{64}$/u
const MAX_EVIDENCE_BYTES = 600_000

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(item => canonical(item ?? null)).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}'
  const text = JSON.stringify(value)
  if (text === undefined) throw new Error('Trusted evidence must be complete JSON')
  return text
}
function digest(value: unknown): string { return createHash('sha256').update(canonical(value)).digest('hex') }
export function externalCapabilities(execution: GovernedExecution): string[] {
  return [...execution.preset.connector_ids.map(id => 'connector:' + id), ...execution.preset.knowledge_space_ids.map(id => 'knowledge:' + id),
    ...(execution.preset.system_prompt_ref ? ['prompt:' + execution.preset.system_prompt_ref] : [])].sort()
}
export function agentDeliveryContext(execution: GovernedExecution) {
  return { engine: execution.preset.provider, model: execution.preset.model_ref,
    context_digest: digest([execution.preset, execution.task]), capabilities: externalCapabilities(execution) }
}

/** Accept only the authority's exact task/attempt and granted capability set. */
export function validateAgentDelivery(value: AgentDeliveryPreparation, config: RuntimeReportConfig, execution: GovernedExecution): void {
  const contract = value?.contract
  const expected = { version: 1, kind: 'agent', realm: config.realm, task_id: execution.task.id, run_id: execution.runId,
    attempt: execution.attempt, worker_id: `agent:${config.binding.agentId}`, node_id: config.nodeId,
    session_ref: execution.sessionRef, responsible_user_id: config.binding.userId, intent: execution.task.intent }
  for (const [key, field] of Object.entries(expected)) if (contract?.[key as keyof AgentDeliveryContract] !== field) throw new Error(`Trusted delivery ${key} mismatch`)
  if (!contract.reviewer_user_id || contract.reviewer_user_id === contract.responsible_user_id ||
    ![value.contract_digest, contract.input_digest, contract.authorization_revision, contract.capability_revision].every(hash => typeof hash === 'string' && HASH.test(hash)) ||
    canonical(contract.intent_contract ?? null) !== canonical(execution.task.intent_contract ?? null) ||
    canonical(contract.execution_context) !== canonical(agentDeliveryContext(execution)) ||
    !Array.isArray(contract.capabilities) || canonical([...contract.capabilities].sort()) !== canonical(['deliverable:file', 'deliverable:text', ...externalCapabilities(execution)].sort()))
    throw new Error('Invalid trusted delivery authority contract')
}

/** Executor-owned journal. A pending receipt is durable before the tool body;
 * uncertainty poisons this execution and is never converted to proof of failure. */
export class TrustedDeliveryJournal {
  private readonly records: string[] = []
  private bytes = 0
  private pending = 0
  private blocked = false
  private sealed = false
  private readonly calls = new Set<string>()
  private readonly failed = new AbortController()
  readonly signal = this.failed.signal
  constructor(private readonly config: RuntimeReportConfig, private readonly execution: GovernedExecution,
    readonly contractDigest: string, private readonly fetcher: typeof fetch = fetch) {}

  private fail(): void { this.blocked = true; this.failed.abort(new Error('Trusted delivery effects require reconciliation; execution cannot be replayed')) }
  private remember(value: unknown): void {
    const text = canonical(value)
    this.bytes += Buffer.byteLength(text)
    if (this.bytes > MAX_EVIDENCE_BYTES || this.records.length >= 240) throw new Error('Complete tool evidence exceeds the delivery bound')
    this.records.push(text)
  }
  private async write(effect: Effect, signal: AbortSignal): Promise<void> {
    const response = await this.fetcher(`${this.config.governanceUrl.replace(/\/+$/u, '')}/v1/runtime/task-runs/${encodeURIComponent(this.execution.runId)}/trusted-delivery/effects/${effect.id}`, {
      method: 'PUT', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      headers: { authorization: `Bearer ${this.config.token}`, 'x-lumo-realm': this.config.realm, 'content-type': 'application/json' }, body: JSON.stringify(effect),
    })
    await response.body?.cancel()
    if (!response.ok) throw new Error(`Trusted effect receipt refused: HTTP ${response.status}`)
  }
  private capabilities(name: string, args: unknown): string[] {
    if (name === 'connector_list') return this.execution.preset.connector_ids.map(id => 'connector:' + id)
    if (name === 'connector_invoke') {
      const id = (args as { connectorId?: unknown })?.connectorId
      if (typeof id === 'string' && this.execution.preset.connector_ids.includes(id)) return ['connector:' + id]
    }
    if (KNOWLEDGE_TOOL_NAMES.includes(name)) return this.execution.preset.knowledge_space_ids.map(id => 'knowledge:' + id)
    throw new Error('Tool has no capability in the frozen delivery contract')
  }
  install(ctx: Context, agent: Agent): void {
    ctx.on('tools/execute', async (exec, next) => {
      if (exec.agent !== agent || String(exec.agent.session.id) !== this.execution.sessionRef) throw new Error('Trusted tool caller mismatch')
      if (exec.name === TASK_PROGRESS_TOOL) return next() // Governance already owns and validates progress records.
      return this.execute(exec, next)
    })
  }
  async execute(exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> {
    try {
      const identity = String(exec.callId)
      if (this.calls.has(identity)) throw new Error('Tool call identity cannot be executed again')
      this.calls.add(identity)
      return await this.observe(exec.name, exec.arguments, this.capabilities(exec.name, exec.arguments), exec.signal, next,
        result => {
          if (result.isError) return false
          if (exec.name !== 'connector_invoke') return true
          const value = result.value as { execution?: { id?: string; state?: string }; operationContract?: { connectorId?: string; operation?: string; connectorVersion?: number; effect?: string } }
          // A transport error or missing execution receipt is not evidence that
          // a write failed. Only the gateway's durable completed receipt is proof.
          if (value?.execution) return value.execution.state === 'completed' && typeof value.execution.id === 'string' && value.execution.id.length > 0
          const contract = value?.operationContract, args = exec.arguments as { connectorId?: unknown; operation?: unknown }
          return contract?.effect === 'read' && contract.connectorId === args.connectorId && contract.operation === args.operation &&
            Number.isSafeInteger(contract.connectorVersion) && contract.connectorVersion! > 0
        }, identity)
    } catch (error) { this.fail(); throw error }
  }
  async prompt(ref: string, signal: AbortSignal, load: () => Promise<string | undefined>): Promise<string> {
    return this.observe('prompt_reference', { ref }, ['prompt:' + ref], signal, async () => {
      const text = await load()
      if (!text) throw new Error('Referenced prompt is missing')
      return text
    }, () => true, 'preset-prompt')
  }
  private async observe<T>(name: string, args: unknown, capabilities: string[], signal: AbortSignal,
    invoke: () => Promise<T>, known: (value: T) => boolean, callId: string): Promise<T> {
    try {
      if (this.blocked || this.sealed || !capabilities.length) throw new Error('Trusted delivery journal is not open')
      signal.throwIfAborted()
      const request = { tool: name, arguments: args, call_id: callId }
      const requestDigest = digest(request)
      const effects: Effect[] = capabilities.map(capability => ({ id: randomUUID(), contract_digest: this.contractDigest, capability, request_digest: requestDigest, state: 'pending' }))
      this.remember({ phase: 'request', effects, request })
      this.pending += effects.length
      // Deliberately no retry around invoke. Partial registration also fails closed.
      for (const effect of effects) await this.write(effect, signal)
      signal.throwIfAborted()
      const value = await invoke()
      const receiptDigest = digest(value)
      this.remember({ phase: 'result', effects: effects.map(effect => effect.id), receipt_digest: receiptDigest, result: value })
      if (signal.aborted || !known(value)) throw new Error('Tool outcome is uncertain; pending effects require reconciliation')
      for (const effect of effects) {
        await this.write({ ...effect, state: 'completed', receipt_digest: receiptDigest, external_id: `${this.execution.sessionRef}:${callId}` }, signal)
        this.pending--
      }
      return value
    } catch (error) { this.fail(); throw error }
  }
  seal(result: GovernedResult): void {
    this.sealed = true
    const original = result.output
    const blocks: { type: 'text'; text: string }[] = []
    if (Array.isArray(original)) for (const block of original) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() && Object.keys(block).every(key => key === 'type' || key === 'text')) blocks.push(block)
      else this.blocked = true
    }
    else if (original !== undefined) this.blocked = true
    blocks.push(...this.records.map(text => ({ type: 'text' as const, text })))
    if (blocks.length > 256) this.blocked = true
    if (blocks.length) result.output = blocks
    if (this.blocked || this.pending) {
      if (result.state === 'COMPLETED') result.state = 'FAILED'
      result.summary = 'Execution stopped with unresolved tool evidence. External effects may have occurred; inspect and reconcile the pending receipts before another attempt.'
    }
    result.trusted_delivery = { contract_digest: this.contractDigest, effects_complete: !this.blocked && this.pending === 0 }
  }
}

/** Stored executor metadata is excluded from the TaskResult itself. */
export function governedDeliveryRequest(result: GovernedResult): { suffix: string; body: unknown } {
  const { trusted_delivery: trusted, ...receipt } = result
  if (trusted) {
    if (!HASH.test(trusted.contract_digest) || result.state === 'COMPLETED' && !trusted.effects_complete) throw new Error('Incomplete trusted delivery cannot be submitted')
    return { suffix: '/trusted-delivery/result', body: { ...trusted, result: receipt } }
  }
  return { suffix: '/result', body: receipt }
}
