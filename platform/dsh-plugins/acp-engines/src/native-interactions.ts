import type { RequestPermissionRequest, RequestPermissionResponse } from './acp-protocol.ts'
import type { JsonRpcConnection } from './jsonrpc.ts'

type Ask = (request: RequestPermissionRequest, detail?: string) => Promise<RequestPermissionResponse>
type Option = { id: string; label: string; description?: string }
type Question = { id: string; prompt: string; multiple: boolean; options: Option[] }
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const text = (value: unknown): string => typeof value === 'string' ? value : ''
const MAX_DETAIL = 65_536

/** Vendor reverse requests share the existing scoped, cancellable Ask lifecycle.
 * Do not auto-accept a plan or fabricate answers when a client cannot display a request. */
export function registerNativeInteractions(rpc: JsonRpcConnection, engineId: string, bridge: {
  sessionId(): string; currentTurn(): string | undefined; ask: Ask
}): void {
  if (!['cursor', 'grok-build'].includes(engineId)) return
  const cursor = engineId === 'cursor'
  rpc.onRequest(cursor ? 'cursor/ask_question' : '_x.ai/ask_user_question', async params => {
    const input = record(params), turn = bridge.currentTurn()
    const active = () => turn !== undefined && bridge.currentTurn() === turn
    const validSession = input.sessionId === undefined ? cursor : input.sessionId === bridge.sessionId()
    const skipped = () => cursor ? { outcome: { outcome: 'skipped' } } : { outcome: 'cancelled' }
    if (!active() || !validSession) return skipped()
    const questions = readQuestions(input.questions, cursor)
    if (!questions) return skipped()
    const answers: Array<{ questionId: string; selectedOptionIds: string[] }> = []
    const grokAnswers: Record<string, string[]> = Object.create(null)
    for (const question of questions) {
      const detail = [question.prompt, ...question.options.map(o => `${o.label}${o.description ? `: ${o.description}` : ''}`)].join('\n\n')
      const selected: string[] = []
      const choose = async (title: string, options: RequestPermissionRequest['options']) => {
        if (!active()) return undefined
        const result = await bridge.ask({ sessionId: bridge.sessionId(), toolCall: { toolCallId: text(input.toolCallId) || 'native-question', title, kind: 'other', rawInput: detail }, options }, detail)
        return active() && result.outcome.outcome === 'selected' ? result.outcome.optionId : undefined
      }
      if (question.multiple) {
        for (const option of question.options) {
          const answer = await choose(`${question.prompt} · ${option.label}`, [
            { optionId: 'include', name: `选入 ${option.label}`, kind: 'allow_once' },
            { optionId: 'omit', name: '不选此项', kind: 'allow_once' },
            { optionId: 'skip', name: '跳过提问', kind: 'reject_once' },
          ])
          if (!answer || answer === 'skip') return skipped()
          if (answer === 'include') selected.push(option.id)
        }
      } else {
        const answer = await choose(question.prompt, [
          ...question.options.map((option, i) => ({ optionId: `option-${i}`, name: option.label, kind: 'allow_once' as const })),
          { optionId: 'skip', name: '跳过提问', kind: 'reject_once' },
        ])
        if (!answer || answer === 'skip') return skipped()
        const option = question.options[Number(answer.slice('option-'.length))]
        if (!option) return skipped()
        selected.push(option.id)
      }
      answers.push({ questionId: question.id, selectedOptionIds: selected })
      grokAnswers[question.prompt] = question.options.filter(o => selected.includes(o.id)).map(o => o.label)
    }
    return cursor ? { outcome: { outcome: 'answered', answers } } : { outcome: 'accepted', answers: grokAnswers }
  })
  rpc.onRequest(cursor ? 'cursor/create_plan' : '_x.ai/exit_plan_mode', async params => {
    const input = record(params), turn = bridge.currentTurn()
    const active = () => turn !== undefined && bridge.currentTurn() === turn
    const cancelled = () => cursor ? { outcome: { outcome: 'cancelled' } } : { outcome: 'cancelled' }
    const rejected = (reason: string) => cursor ? { outcome: { outcome: 'rejected', reason } } : { outcome: 'rejected', reason }
    if (!active() || (input.sessionId === undefined ? !cursor : input.sessionId !== bridge.sessionId())) return cancelled()
    const plan = text(cursor ? input.plan : input.planContent)
    const detail = [text(input.name), text(input.overview), plan, ...(Array.isArray(input.todos) && input.todos.length ? [JSON.stringify(input.todos, null, 2)] : [])].filter(Boolean).join('\n\n')
    if (!plan.trim() || Buffer.byteLength(detail, 'utf8') > MAX_DETAIL) return rejected('无法显示完整计划：计划为空或超过 64 KiB，请缩短后重新请求确认。')
    const result = await bridge.ask({ sessionId: bridge.sessionId(), toolCall: { toolCallId: text(input.toolCallId) || 'native-plan', title: text(input.name) || '确认执行计划', kind: 'switch_mode', rawInput: detail }, options: [
      { optionId: 'approve', name: '批准此计划', kind: 'allow_once' },
      { optionId: 'reject', name: '拒绝此计划', kind: 'reject_once' },
    ] }, detail)
    if (!active() || result.outcome.outcome !== 'selected') return cancelled()
    if (result.outcome.optionId !== 'approve') return rejected('用户拒绝此计划')
    return cursor ? { outcome: { outcome: 'accepted' } } : { outcome: 'approved' }
  })
}

function readQuestions(value: unknown, cursor: boolean): Question[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 16) return undefined
  const questions: Question[] = [], ids = new Set<string>(), prompts = new Set<string>()
  for (const [index, raw] of value.entries()) {
    const q = record(raw), prompt = text(cursor ? q.prompt : q.question), id = cursor ? text(q.id) : String(index)
    if (!prompt.trim() || !id || ids.has(id) || (!cursor && prompts.has(prompt)) || !Array.isArray(q.options) || !q.options.length || q.options.length > 32) return undefined
    const options: Option[] = [], optionIds = new Set<string>()
    for (const rawOption of q.options) {
      const o = record(rawOption), label = text(o.label), optionId = cursor ? text(o.id) : label
      if (!label.trim() || !optionId || optionIds.has(optionId)) return undefined
      options.push({ id: optionId, label, ...(typeof o.description === 'string' ? { description: o.description } : {}) })
      optionIds.add(optionId)
    }
    questions.push({ id, prompt, multiple: (cursor ? q.allowMultiple : q.multiSelect ?? q.multi_select) === true, options })
    ids.add(id); prompts.add(prompt)
  }
  return Buffer.byteLength(JSON.stringify(questions), 'utf8') <= MAX_DETAIL ? questions : undefined
}
