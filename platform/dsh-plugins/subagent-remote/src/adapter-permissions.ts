import { createHash } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Ask } from '../../../shared/seam-contracts/asks.ts'

/** Forward native choices to the live parent owner's existing human question UI.
 * A callback carries no authority to auto-select or expand the available choices. */
export function adapterPermissionResponder(parent: Agent, signal: AbortSignal, authorize: () => Promise<void>) {
  const receipts = new Map<string, { digest: string; result: Promise<{ value?: string }> }>()
  return async (raw: unknown): Promise<{ value?: string }> => {
    const ask = raw as Ask
    if (!ask || typeof ask.id !== 'string' || !/^session:acp-[A-Za-z0-9._:-]{1,200}$/u.test(ask.id)
      || typeof ask.title !== 'string' || ask.title.length > 500 || (ask.detail !== undefined && (typeof ask.detail !== 'string' || ask.detail.length > 65536))
      || !Array.isArray(ask.options) || !ask.options.length || ask.options.length > 16
      || ask.options.some(o => typeof o.id !== 'string' || o.id.length > 200 || typeof o.label !== 'string' || o.label.length > 500 || !['allow_once', 'allow_always', 'reject_once', 'reject_always'].includes(o.permissionKind ?? ''))
      || new Set(ask.options.map(o => o.id)).size !== ask.options.length || !Number.isFinite(Date.parse(ask.expires_at))) throw new Error('Invalid adapter permission request')
    const digest = createHash('sha256').update(JSON.stringify(ask)).digest('hex')
    const previous = receipts.get(ask.id)
    if (previous) {
      if (previous.digest !== digest) throw new Error('Permission request changed')
      const answer = await previous.result
      await authorize(); signal.throwIfAborted()
      return Date.parse(ask.expires_at) <= Date.now() ? {} : answer
    }
    if (receipts.size >= 128) throw new Error('Adapter permission limit reached')
    const result = (async () => {
      await authorize(); signal.throwIfAborted()
      if (Date.parse(ask.expires_at) <= Date.now()) return {}
      const questions = parent.ctx.get('userQuestions') as { ask(request: { agent: Agent; signal: AbortSignal; questions: { id: string; question: string; detail: string; options: { label: string }[] }[] }): Promise<{ answers: { id: string; selected: string[]; custom?: string }[] }> } | undefined
      if (!questions) return {}
      const labels = ask.options!.map((o, i) => `${i + 1}. ${o.label} (${o.permissionKind})`)
      const active = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(900_000, Date.parse(ask.expires_at) - Date.now())))])
      const response = await questions.ask({ agent: parent, signal: active, questions: [{ id: ask.id, question: ask.title,
        detail: ask.detail ?? '远程工具请求权限。请核对操作后选择。', options: labels.map(label => ({ label })) }] })
      await authorize(); active.throwIfAborted()
      const answer = response.answers.find(item => item.id === ask.id)
      const index = answer?.selected.length === 1 && !answer.custom ? labels.indexOf(answer.selected[0]!) : -1
      return index < 0 ? {} : { value: ask.options![index]!.id }
    })()
    receipts.set(ask.id, { digest, result })
    return result
  }
}
