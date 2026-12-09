/** References are data, never authorization to read another session. */
export interface MemoryReference {
  session_id: string
  from_seq: number
  to_seq: number
  cluster_id?: string
}

export interface AutomationTrigger {
  binding_id: string
  event_id: string
  kind: 'bot' | 'ci-failure' | 'ci-success'
  session_ref?: string
  run_id?: string
  text: string
  memory_ref?: MemoryReference
  ci?: Record<string, unknown>
}

export interface AutomationReceipt {
  event_id: string
  session_ref: string
  state: 'completed' | 'failed' | 'uncertain' | 'limit-reached' | 'ci-passed'
  attempt: number
  run_id?: string
  summary: string
}

const id = /^[A-Za-z0-9._:@/-]{1,200}$/u
const validId = (value: unknown): value is string => typeof value === 'string' && id.test(value)
export function parseMemoryReference(value: unknown): MemoryReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid memory_ref')
  const r = value as MemoryReference
  if (!validId(r.session_id) || !Number.isSafeInteger(r.from_seq) || r.from_seq < 0
    || !Number.isSafeInteger(r.to_seq) || r.to_seq < r.from_seq || r.to_seq - r.from_seq >= 200
    || (r.cluster_id !== undefined && !validId(r.cluster_id))) throw new Error('Invalid memory_ref range or identity')
  return { session_id: r.session_id, from_seq: r.from_seq, to_seq: r.to_seq, ...(r.cluster_id === undefined ? {} : { cluster_id: r.cluster_id }) }
}

export function parseCIContext(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid CI context')
  const r = value as Record<string, unknown>
  if (typeof r.repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(r.repository) || !validId(r.run_id) || typeof r.head_sha !== 'string' || !/^[a-f0-9]{40}$/u.test(r.head_sha) || JSON.stringify(r).length > 64_000) throw Error('Invalid CI context identity or size')
  if (r.current_head_sha !== undefined && r.current_head_sha !== r.head_sha) throw Error('CI context is stale')
  return structuredClone(r)
}

export function parseAutomationTrigger(value: unknown): AutomationTrigger {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid automation trigger')
  const r = value as AutomationTrigger
  if (!validId(r.binding_id) || !validId(r.event_id) || !['bot', 'ci-failure', 'ci-success'].includes(r.kind)
    || (r.session_ref !== undefined && !validId(r.session_ref)) || (r.run_id !== undefined && !validId(r.run_id))
    || typeof r.text !== 'string' || r.text.length > 32_000 || (r.kind !== 'ci-success' && !r.text.trim())
    || (r.kind !== 'bot' && (!r.run_id || !validId(r.run_id) || !r.session_ref || !validId(r.session_ref)))) throw new Error('Invalid automation trigger fields')
  return { binding_id: r.binding_id, event_id: r.event_id, kind: r.kind, text: r.text,
    ...(r.session_ref === undefined ? {} : { session_ref: r.session_ref }),
    ...(r.run_id === undefined ? {} : { run_id: r.run_id }),
    ...(r.memory_ref === undefined ? {} : { memory_ref: parseMemoryReference(r.memory_ref) }),
    ...(r.ci === undefined ? {} : { ci: parseCIContext(r.ci) }) }
}
