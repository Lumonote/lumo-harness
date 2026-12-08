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
    ...(r.memory_ref === undefined ? {} : { memory_ref: parseMemoryReference(r.memory_ref) }) }
}
