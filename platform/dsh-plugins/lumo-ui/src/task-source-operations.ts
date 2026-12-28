import { randomInt, randomUUID } from 'node:crypto'
import { actionInput } from './task-action-core.ts'
import type { SourceAudit, SourceAuditEvent } from './task-source-audit.ts'
import { TaskSourceError, type taskSources } from './task-sources.ts'

export interface Owner { realm: string; userId: string; projectId?: string | undefined }
export interface ChatBinding { sessionId: string; channel: 'platform' | 'acp' }
export type Registry = ReturnType<typeof taskSources>
export type LoadSources = () => Promise<Registry>
type Status = SourceAuditEvent['status']
type Entry = Omit<SourceAuditEvent, 'status'>

export class AuditUnavailable extends Error {
  constructor() { super('操作审计不可用，已停止后续操作。已提交的请求请先到目标系统核对。') }
}
export class OperationError extends TaskSourceError {
  constructor(readonly status: number, message: string, readonly code: string) { super(message) }
}
const stale = () => new OperationError(409, '确认已失效、已用过或配置发生变化，请重新预览。', 'stale')
export const malformed = () => new OperationError(400, '操作请求格式不正确。', 'bad_request')

export class SourceTrace {
  readonly details: Entry
  constructor(private readonly audit: SourceAudit, owner: Owner, operation: string, sessionId?: string, requestId: string = randomUUID()) {
    this.details = {
      realm: owner.realm, userId: owner.userId, requestId, operation,
      ...(owner.projectId && { projectId: owner.projectId }),
      channel: sessionId === undefined ? 'panel' : 'chat', ...(sessionId && { sessionId }),
    }
  }
  log(status: Status, code?: string, operation = this.details.operation) {
    try { this.audit.record({ ...this.details, operation, status, ...(code && { code }) }) }
    catch { throw new AuditUnavailable() }
  }
}

interface Preview {
  confirmationId: string
  action: string
  label: string
  target: string
  labels: Record<string, string>
  input: Record<string, string>
  expiresAt: number
  phrase: string
}
interface Waiting extends ChatBinding {
  signal: AbortSignal
  finish(result: string | Error): void
}
interface Ticket {
  owner: string
  project: string
  source: string
  revision: string
  preview: Preview
  trace: SourceTrace
  timer: NodeJS.Timeout
  chat?: Waiting | undefined
  detach?: () => void
}
const ownerKey = ({ realm, userId }: Owner) => JSON.stringify([realm, userId])
const lockKey = (owner: Owner, id: string) => JSON.stringify([ownerKey(owner), id])
const chatMatches = (ticket: Ticket, binding?: ChatBinding) =>
  ticket.chat?.channel === binding?.channel && ticket.chat?.sessionId === binding?.sessionId

function authorized(registry: Registry, id: string, actionId: string, trace: SourceTrace) {
  const source = registry.sources.find(item => item.id === id)
  const metadata = source?.actions?.find(item => item.id === actionId)
  if (source) Object.assign(trace.details, { provider: source.provider, instance: source.id })
  if (!metadata) throw new OperationError(404, '找不到该实例或操作。', 'not_found')
  trace.details.action = metadata.id
  if (!metadata.allowed) throw new OperationError(403, '实例权限或当前角色不允许此操作。', 'forbidden')
  const resolved = registry.resolve(id, metadata.id)
  if (!resolved?.action.run) throw new OperationError(409, metadata.setup || '请先完成操作配置。', 'unconfigured')
  return { ...resolved, run: resolved.action.run }
}

// Only resource identifiers from validated fields are auditable. Do not log
// task titles, assignees, descriptions, URLs, full arguments or approval tokens.
function resource(provider: string | undefined, input: Record<string, string>) {
  if (provider === 'k8s' || provider === 'docker') return input.name
  if (provider === 'zentao') return input.taskId
  if (provider === 'gitlab') return input.jobId || input.deploymentId || input.ref
  if (provider === 'zadig') return input.version
  return
}

/** One queue per host. Chat and settings share locks and revocation, but
 * confirmations from the two origins can never redeem one another. */
export class SourceOperations {
  private readonly pending = new Map<string, Ticket>()
  private readonly running = new Set<string>()
  private closed = false
  constructor(readonly audit: SourceAudit) {}
  trace(owner: Owner, operation: string, sessionId?: string, requestId?: string) {
    return new SourceTrace(this.audit, owner, operation, sessionId, requestId)
  }
  private take(ticket: Ticket) {
    if (!this.pending.delete(ticket.preview.confirmationId)) return false
    clearTimeout(ticket.timer)
    ticket.detach?.()
    return true
  }
  private revoke(ticket: Ticket, status: 'expired' | 'cancelled', code: string) {
    if (!this.take(ticket)) return
    let error: Error = status === 'expired' ? new Error('确认已过期，未执行操作。') : new Error('确认已撤销，未执行操作。')
    try { ticket.trace.log(status, code, 'approval') } catch { error = new AuditUnavailable() }
    ticket.chat?.finish(error)
  }
  invalidate(owner: Owner, id: string) {
    for (const ticket of this.pending.values()) {
      if (ticket.owner === ownerKey(owner) && ticket.source === id) this.revoke(ticket, 'cancelled', 'invalidated')
    }
  }
  close() {
    this.closed = true
    for (const ticket of this.pending.values()) this.revoke(ticket, 'cancelled', 'shutdown')
    if (!this.running.size) this.audit.close()
  }
  list(owner: Owner, channel: ChatBinding['channel'], sessions: string[]) {
    const previews: (Preview & ChatBinding)[] = []
    for (const ticket of this.pending.values()) {
      const { chat, preview } = ticket
      if (ticket.owner !== ownerKey(owner) || ticket.project !== (owner.projectId ?? '') ||
          !chat || chat.channel !== channel || !sessions.includes(chat.sessionId)) continue
      if (preview.expiresAt <= Date.now()) this.revoke(ticket, 'expired', 'expired')
      else previews.push({ ...preview, sessionId: chat.sessionId, channel })
    }
    return previews
  }

  prepare(owner: Owner, registry: Registry, id: string, actionId: string, raw: unknown, trace: SourceTrace, chat?: Waiting): Preview {
    if (this.closed || chat?.signal.aborted) throw stale()
    const { action, target, revision } = authorized(registry, id, actionId, trace)
    const input = actionInput(action, raw)
    const ref = resource(trace.details.provider, input)
    if (ref) trace.details.resource = ref
    if (this.running.has(lockKey(owner, id))) throw new OperationError(409, '该实例正在执行其他操作，请稍后重新核对。', 'busy')
    if (this.pending.size >= 128) throw new OperationError(429, '待确认的操作过多，请取消旧预览或稍后重试。', 'limit')
    // Chat tools also have a host deadline. Leave time for the configured upstream timeout.
    const ttl = chat ? 115_000 - registry.timeoutMs(id) : 120_000
    const preview: Preview = {
      confirmationId: randomUUID(), action: action.id, label: action.label, target, input,
      labels: Object.fromEntries(action.fields.map(field => [field.key, field.label])),
      phrase: '确认 ' + randomInt(100000, 1000000), expiresAt: Date.now() + ttl,
    }
    trace.log('pending', undefined, 'prepare')
    const ticket: Ticket = {
      owner: ownerKey(owner), project: owner.projectId ?? '', source: id, revision, preview, trace, chat,
      timer: setTimeout(() => this.revoke(ticket, 'expired', 'expired'), ttl).unref(),
    }
    this.pending.set(preview.confirmationId, ticket)
    if (chat) {
      const abort = () => this.revoke(ticket, 'cancelled', 'aborted')
      chat.signal.addEventListener('abort', abort, { once: true })
      ticket.detach = () => chat.signal.removeEventListener('abort', abort)
    }
    return preview
  }

  // The AI only receives the final outcome. The ID and random phrase are
  // delivered exclusively to the local conversation UI.
  propose(owner: Owner, registry: Registry, id: string, actionId: string, raw: unknown, trace: SourceTrace, binding: ChatBinding, signal: AbortSignal) {
    let finish!: Waiting['finish']
    const result = new Promise<string>((resolve, reject) => {
      finish = outcome => outcome instanceof Error ? reject(outcome) : resolve(outcome)
    })
    this.prepare(owner, registry, id, actionId, raw, trace, { ...binding, signal, finish })
    return result
  }

  async answer(owner: Owner, source: string | undefined, stage: string, body: Record<string, unknown>,
    load: LoadSources, trace: SourceTrace, disconnected: () => boolean, binding?: ChatBinding): Promise<string> {
    const key = body['confirmationId']
    if (typeof key !== 'string') throw malformed()
    const ticket = this.pending.get(key)
    if (!ticket || ticket.owner !== ownerKey(owner) || ticket.project !== (owner.projectId ?? '') ||
        !chatMatches(ticket, binding) || (!binding && ticket.source !== source)) throw stale()
    const { preview, chat } = ticket
    Object.assign(trace.details, ticket.trace.details, { operation: 'approval' })
    const cancel = stage === 'cancel' || (binding && body['decision'] === 'reject')
    const allowed = ['confirmationId', ...(!cancel ? ['phrase'] : []), ...(binding ? ['sessionId', 'channel', 'decision'] : [])]
    const invalid = Object.keys(body).some(k => !allowed.includes(k)) ||
      (binding && body['decision'] !== 'approve' && body['decision'] !== 'reject')
    if (preview.expiresAt <= Date.now()) { this.revoke(ticket, 'expired', 'expired'); throw stale() }
    if (invalid || (!cancel && body['phrase'] !== preview.phrase)) {
      this.take(ticket)
      chat?.finish(new Error('确认无效，未执行操作。'))
      if (invalid) throw malformed()
      throw new OperationError(403, '确认短语不匹配，需重新预览。', 'phrase_mismatch')
    }
    if (cancel) {
      this.take(ticket)
      chat?.finish(new Error('用户拒绝了本次操作，未执行。请勿自行重试。'))
      trace.log(binding ? 'denied' : 'cancelled', binding ? 'rejected' : 'cancelled', binding ? 'approval' : 'cancel')
      return '已取消，未执行操作。'
    }
    // Still revocable during the last credential lookup. Claim and acquire
    // the shared instance lock in one synchronous turn.
    const registry = await load().catch(error => {
      if (this.take(ticket)) chat?.finish(new Error('无法复核权限，未执行操作。'))
      throw error
    })
    if (!this.take(ticket)) throw stale()
    const lock = lockKey(owner, ticket.source)
    try {
      const resolved = authorized(registry, ticket.source, preview.action, trace)
      if (this.closed || resolved.revision !== ticket.revision || preview.expiresAt <= Date.now() ||
          chat?.signal.aborted || disconnected() || this.running.has(lock)) throw stale()
      const input = actionInput(resolved.action, preview.input)
      trace.log('succeeded', 'approved')
      trace.details.operation = 'execute'
      trace.log('requested')
      this.running.add(lock)
      this.invalidate(owner, ticket.source)
      const signal = AbortSignal.timeout(registry.timeoutMs(ticket.source))
      try {
        let message: string
        try { message = await resolved.run(input, signal) }
        catch (error) {
          if (signal.aborted) throw new OperationError(504, '操作超时，结果未知。请先核对外部系统，避免重复执行。', 'timeout')
          throw new OperationError(502, error instanceof TaskSourceError ? error.message : '无法确认操作结果，请先核对外部系统，避免重复执行。', 'upstream')
        }
        trace.log('succeeded')
        chat?.finish(message)
        return message
      } finally {
        this.running.delete(lock)
        if (this.closed && !this.running.size) this.audit.close()
      }
    } catch (error) {
      chat?.finish(error instanceof TaskSourceError || error instanceof AuditUnavailable ? error : new Error('变更未能确认，请核对外部状态。'))
      throw error
    }
  }
}
