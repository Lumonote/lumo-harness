import { validModelId } from './session-models.ts'

/** Observations from one session/prompt. Missing fields are unknown, even on success. */
export interface TurnMetrics {
  modelId?: string
  modelSource?: 'usage' | 'session'
  totalTokens?: number
  inputTokens?: number
  outputTokens?: number
  costUsd?: number
}

const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0
const amount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER
const validTokens = (total: unknown, input: unknown, output: unknown): total is number =>
  count(total) && (input == null || count(input) && input <= total) && (output == null || count(output) && output <= total)
    && (input == null || output == null || input + output === total)

/** Project only fields safe to preserve across restarts. Invalid optional telemetry
 * should not prevent reading the rest of an old conversation. */
export function readTurnMetrics(value: TurnMetrics): TurnMetrics {
  const { modelId, modelSource, totalTokens, inputTokens, outputTokens, costUsd } = value
  const result: TurnMetrics = {}
  if (validModelId(modelId) && (modelSource === 'session' || modelSource === 'usage')) {
    result.modelId = modelId
    result.modelSource = modelSource
  }
  if (validTokens(totalTokens, inputTokens, outputTokens)) {
    result.totalTokens = totalTokens
    if (count(inputTokens)) result.inputTokens = inputTokens
    if (count(outputTokens)) result.outputTokens = outputTokens
  }
  if (amount(costUsd)) result.costUsd = costUsd
  return result
}

/** ACP token_usage (https://agentclientprotocol.com/rfds/token-usage) describes one
 * or more completed calls. Never add cumulativeUsage, context occupancy or the
 * ambiguous legacy PromptResponse.usage to this sum. Memory use is constant. */
export class TurnMeter {
  private seen = false
  private valid = true
  private total = 0
  private input: number | undefined = 0
  private output: number | undefined = 0
  private model: string | undefined
  private reportedModel = false
  constructor(private selected?: string) {}

  changedModel(id?: string) {
    if (id !== this.selected) this.selected = undefined
  }

  observe(update: Record<string, unknown>) {
    const { totalTokens, inputTokens, outputTokens } = object(update.usage)
    const model = validModelId(update.model) ? update.model : undefined
    if (update.model != null) this.reportedModel = true
    this.model = !this.seen || this.model === model ? model : undefined
    this.seen = true
    if (!validTokens(totalTokens, inputTokens, outputTokens) || !count(this.total + totalTokens)) {
      this.valid = false
      return
    }
    this.total += totalTokens
    this.input = this.input !== undefined && count(inputTokens) ? this.input + inputTokens : undefined
    this.output = this.output !== undefined && count(outputTokens) ? this.output + outputTokens : undefined
  }

  finish(meta?: unknown): TurnMetrics {
    const result: TurnMetrics = {}
    if (this.seen && this.valid) {
      result.totalTokens = this.total
      if (this.input !== undefined) result.inputTokens = this.input
      if (this.output !== undefined) result.outputTokens = this.output
      if (this.model) { result.modelId = this.model; result.modelSource = 'usage' }
    }
    if (!this.reportedModel && validModelId(this.selected) && object(meta)['lumo.dev/model-rerouted'] !== true) {
      result.modelId = this.selected
      result.modelSource = 'session'
    }
    // Optional, explicitly turn-scoped adapter receipt. ACP usage_update.cost is cumulative.
    const cost = object(object(meta)['lumo.dev/turn-cost'])
    if (cost.currency === 'USD' && amount(cost.amount)) result.costUsd = cost.amount
    return result
  }
}

/** Codex can repeat the previous call at the beginning of a request. Use the
 * thread total to deduplicate and detect missing calls, never as turn usage.
 * Without a baseline after resume we cannot distinguish replay from new work. */
export class CodexTurnMeter {
  private valid: boolean
  private input = 0
  private output = 0
  private seen = false
  rerouted = false
  constructor(public watermark?: number) { this.valid = watermark !== undefined }

  observe(tokenUsage: unknown) {
    const { total, last } = object(tokenUsage)
    const current = object(total).totalTokens
    if (!count(current)) { this.valid = false; return }
    const previous = this.watermark
    if (current === previous) return
    if (previous !== undefined && current < previous) {
      // Do not rewind the deduplication baseline on a delayed notification.
      this.valid = false
      return
    }
    this.watermark = current
    const { inputTokens, outputTokens, totalTokens } = object(last)
    if (previous === undefined || !validTokens(totalTokens, inputTokens, outputTokens)
      || !count(inputTokens) || !count(outputTokens) || current - previous !== totalTokens) {
      this.valid = false
      return
    }
    this.seen = true
    this.input += inputTokens
    this.output += outputTokens
  }

  usage() {
    if (!this.valid || !this.seen) return undefined
    return { totalTokens: this.input + this.output, inputTokens: this.input, outputTokens: this.output }
  }
}
