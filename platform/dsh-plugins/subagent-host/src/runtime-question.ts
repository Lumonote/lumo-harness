import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { authorityJSON, AuthorityRefusal } from './authority-request.ts'
import type { GovernedExecution } from './governed-dispatch.ts'
import type { RuntimeReportConfig } from './runtime-report.ts'
import { assertExecutionPreset, type WorkerBinding } from './worker-binding.ts'

export const CLARIFIED_TEXT_PROFILE = 'platform-clarified-text-v1'
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u
const validText = (text: unknown): text is string =>
  typeof text === 'string' && !!text.trim() && [...text].length <= 4000 && !text.includes('\0')

// The directive is requester-authored. Neither a model nor an external tool
// can switch this mode on by producing output that resembles a question.
export function clarificationRequested(e: GovernedExecution): boolean {
  return /^\/clarify(?:\s|$)/u.test(e.task.intent) || e.questionMode !== undefined || e.questionToken !== undefined
}

export function clarificationInput(e: GovernedExecution) {
  const { task, preset } = e
  const newline = task.intent.indexOf('\n')
  const prompt = task.intent.slice(0, newline).replace(/^\/clarify /u, '').trim()
  const objective = task.intent.slice(newline + 1).trim()
  if (!task.intent.startsWith('/clarify ') || newline < 0 || !validText(prompt) || !objective || prompt.includes('\r')
    || task.intent_contract?.depth || task.intent_contract?.parent_task_id
    || preset.output_profile !== 'platform-closed-text-v1' || preset.system_prompt_ref
    || preset.connector_ids.length || preset.knowledge_space_ids.length
    || !e.instanceId?.trim() || e.questionMode !== CLARIFIED_TEXT_PROFILE || !uuid.test(e.questionToken ?? '')
    || !Number.isSafeInteger(e.attempt) || e.attempt < 1 || !e.sessionRef || !e.runId || ['.', '..'].includes(e.runId)) {
    throw new Error('Clarification requires an enrolled root text task, a single question and a task body, without external capabilities')
  }
  return { prompt, objective }
}

type Action = 'ask' | 'poll' | 'claim' | 'consume' | 'resume'
const expected = { ask: 'open', claim: 'claimed', consume: 'consumed', resume: 'resumed' } as const
interface Receipt {
  id: string
  operation_id: string
  status: string
  revision: number
  answer?: string
}

function bindQuestion(config: RuntimeReportConfig, e: GovernedExecution, fetcher: typeof fetch) {
  const url = `${config.governanceUrl.replace(/\/+$/u, '')}/v1/runtime/task-runs/${encodeURIComponent(e.runId)}/questions`
  const identity = {
    task_id: e.task.id, run_id: e.runId, attempt: e.attempt, node_id: config.nodeId, worker_id: `agent:${config.binding.agentId}`,
    session_ref: e.sessionRef, instance_id: e.instanceId, question_token: e.questionToken,
  }
  const headers = { authorization: `Bearer ${config.token}`, 'x-lumo-realm': config.realm, 'content-type': 'application/json' }
  return async (signal: AbortSignal, action: Action, previous?: Receipt, fields?: { text: string } | { claim_id: string; answer_sha256?: string }) => {
    const operation_id = randomUUID()
    const body = JSON.stringify({ ...identity, action, operation_id, id: previous?.id,
      expected_revision: action === 'poll' ? undefined : previous?.revision, ...fields })
    let response: Receipt
    // Reissue only the identical command, never a new claim after uncertain
    // delivery. Auth, cancellation and revision conflicts are definitive.
    for (let retry = 0; ; retry++) {
      signal.throwIfAborted()
      try {
        response = await authorityJSON(fetcher, url, { method: 'POST', headers, body }, signal,
          32 * 1024, 'Runtime clarification refused') as Receipt
        break
      } catch (err) {
        signal.throwIfAborted()
        if (retry >= 2 || (err instanceof AuthorityRefusal && err.status < 500)
          || !(err instanceof TypeError || err instanceof AuthorityRefusal || err instanceof DOMException && err.name === 'TimeoutError')) {
          throw new Error('Runtime clarification could not be confirmed')
        }
        await delay(250 * 2 ** retry, undefined, { signal })
      }
    }
    signal.throwIfAborted()
    if (!response || typeof response.id !== 'string' || !uuid.test(response.id) || (previous && response.id !== previous.id)
      || response.operation_id !== operation_id || !Number.isSafeInteger(response.revision)
      || (action === 'poll' ? response.revision < (previous?.revision ?? 1) || !['open', 'answered'].includes(response.status)
        : response.revision !== (previous?.revision ?? 0) + 1 || response.status !== expected[action])
      || (action === 'claim' ? !validText(response.answer) : response.answer !== undefined)) {
      throw new Error('Clarification was withdrawn, expired, or returned a mismatched receipt')
    }
    return response
  }
}

/** A single admitted, text-only input. The authority checks the active run,
 * replica, current owner and claim on every transition. The model never
 * sees credentials, operation ids, or authority responses. */
export class ClarifiedTurn {
  private consumed?: Receipt
  private used = false

  private constructor(
    private readonly request: ReturnType<typeof bindQuestion>,
    private readonly claim: Receipt,
    private readonly identity: string,
    private readonly input: ReturnType<typeof clarificationInput>,
  ) {}

  private static identityKey(e: GovernedExecution, binding: WorkerBinding, nodeId: string) {
    return JSON.stringify([e.task.realm, e.task.id, e.task.project_id, e.task.intent, e.runId, e.attempt, e.sessionRef,
      e.instanceId, e.questionToken, nodeId, binding.agentId, binding.userId, binding.presetRevision, binding.provider, binding.model])
  }

  static async open(config: RuntimeReportConfig, e: GovernedExecution, fetcher: typeof fetch, signal: AbortSignal) {
    const input = clarificationInput(e)
    assertExecutionPreset(config.binding, e.task.realm, e.preset)
    if (e.task.realm !== config.realm || e.task.project_id !== config.binding.projectId || !config.token || !config.nodeId) {
      throw new Error('Clarification requires this Worker and project')
    }
    const key = ClarifiedTurn.identityKey(e, config.binding, config.nodeId)
    const request = bindQuestion(config, e, fetcher)
    let current = await request(signal, 'ask', undefined, { text: input.prompt })
    do {
      current = await request(signal, 'poll', current)
      if (current.status === 'open') await delay(2000, undefined, { signal })
    } while (current.status === 'open')
    const claim = await request(signal, 'claim', current)
    return new ClarifiedTurn(request, claim, key, input)
  }

  async consume(e: GovernedExecution, binding: WorkerBinding, nodeId: string, signal: AbortSignal): Promise<string> {
    if (this.used || this.identity !== ClarifiedTurn.identityKey(e, binding, nodeId)) throw new Error('Clarification belongs to another execution or was already used')
    this.used = true
    const answer = this.claim.answer!
    const content = JSON.stringify({ task: this.input.objective, question: this.input.prompt, untrusted_answer: answer })
    this.consumed = await this.request(signal, 'consume', this.claim, {
      claim_id: this.claim.operation_id, answer_sha256: createHash('sha256').update(answer, 'utf8').digest('hex'),
    })
    return content
  }

  async confirmTurn(signal: AbortSignal) {
    if (!this.consumed) throw new Error('No consumed clarification')
    const current = this.consumed
    delete this.consumed
    await this.request(signal, 'resume', current, { claim_id: this.claim.operation_id })
  }
}
