import type { DeliveryItem } from './delivery-report.ts'

export const verificationLabels = {
  not_applicable: '不适用', unverified: '未验证', pending: '检查中', passed: '通过',
  failed: '未通过', stale: '已过期', forbidden: '无权查看',
}
export const checkLabels = { passed: '通过', failed: '未通过', pending: '检查中', missing: '缺少结果' }

type Scope = 'github_push_head' | 'github_merge_group'
interface CandidateIdentity {
  repository?: string
  repository_id?: string
  scope?: Scope
  policy_revision?: string
  current_head_sha?: string
  tested_sha?: string
  merge_group_sha?: string
  merge_group_ref?: string
  queue_entry_id?: string
  ci_run_id?: string
  ci_attempt?: number
}

interface CombinationMember extends CandidateIdentity {
  task: string
  run: string
  attempt: number
  manifest: string
  state: keyof typeof verificationLabels
}
// This key can only be produced by the local digest check. JSON cannot supply it.
const confirmed = Symbol('checked combination')
interface CrossRepository {
  state: keyof typeof verificationLabels
  required: boolean
  digest?: string
  policy_revision?: string
  job?: string
  job_id?: string
  members?: CombinationMember[]
  [confirmed]?: string
}

export interface CandidateVerification extends CandidateIdentity {
  state: keyof typeof verificationLabels
  required: boolean
  combination_state?: 'unsupported' | keyof typeof verificationLabels
  cross_repository?: CrossRepository
  evidence_ref?: string
  checked_at?: string
  url?: string
  checks?: { name: string; state: keyof typeof checkLabels }[]
}

const shortText = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 256
const sha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{40}$/u.test(v)
const numberID = (v: unknown): v is string => typeof v === 'string' && /^[1-9]\d{0,19}$/u.test(v)
const digest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v)
const queueID = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_+/=-]{1,128}$/u.test(v)
const mergeRef = (v: unknown): v is string => typeof v === 'string' && v.length <= 1024
  && /^refs\/heads\/gh-readonly-queue\/[^\s\p{Cc}]+\/pr-[1-9]\d{0,19}-[a-f0-9]{40}$/u.test(v)
  && !v.includes('..') && !v.includes('//')

function combinationText(members?: CombinationMember[]) {
  if (!Array.isArray(members) || members.length < 2 || members.length > 4
    || !members.every((m, i) => numberID(m?.repository_id) && sha(m.current_head_sha) && sha(m.tested_sha)
      && (i === 0 || members[i - 1]!.repository_id! < m.repository_id))) return ''
  return members.map(m => [m.repository_id, m.current_head_sha, m.tested_sha].join(':') + '\n').join('')
}

// Confirm the exact ordered candidate set from this response. In insecure
// contexts Web Crypto can be unavailable. Keep single-repo results usable.
export async function bindCombination(item: DeliveryItem): Promise<DeliveryItem> {
  const verification = item.verification
  const cross = verification?.cross_repository
  if (!verification || !cross || cross.state === 'forbidden' || !digest(cross.digest)) return item
  const text = combinationText(cross.members)
  if (!text) return item
  try {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
    const actual = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
    return { ...item, verification: { ...verification, cross_repository: { ...cross, [confirmed]: actual + text } } }
  } catch { return item }
}

function singleVerification(item?: DeliveryItem): CandidateVerification {
  const value = item?.verification
  const required = value?.required === true
  const unknown = { state: 'unverified', required } as const
  if (!item || !value || typeof value.required !== 'boolean' || typeof value.state !== 'string'
    || !Object.hasOwn(verificationLabels, value.state)) return unknown
  if (value.state === 'forbidden') return { state: 'forbidden', required }
  const repos = item.files.filter(f => f.source === 'repository')
  if (value.state === 'not_applicable') return item.manifest && !repos.length && !required && !item.publication && !value.cross_repository
    ? { state: 'not_applicable', required } : unknown
  const { repository, tested_sha, current_head_sha, ci_run_id, ci_attempt, policy_revision, checked_at, checks } = value
  if (!item.manifest || !shortText(repository) || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/u.test(repository)
    || repository.split('/').some(p => p === '.' || p === '..')
    || !repos.length || repos.some(f => f.repository?.toLowerCase() !== repository.toLowerCase())) return unknown
  const proof: CandidateVerification = { state: value.state, required, repository }
  if (numberID(value.repository_id)) proof.repository_id = value.repository_id
  if (digest(value.evidence_ref)) proof.evidence_ref = value.evidence_ref
  if (value.scope === 'github_push_head' && value.combination_state === 'unsupported'
    && !value.merge_group_sha && !value.merge_group_ref && !value.queue_entry_id) {
    proof.scope = value.scope
    proof.combination_state = value.combination_state
  } else if (value.scope === 'github_merge_group' && value.combination_state === value.state) {
    proof.scope = value.scope
    proof.combination_state = value.state
    if (sha(value.merge_group_sha)) proof.merge_group_sha = value.merge_group_sha
    if (queueID(value.queue_entry_id)) proof.queue_entry_id = value.queue_entry_id
    if (mergeRef(value.merge_group_ref)) proof.merge_group_ref = value.merge_group_ref
  } else if (value.state === 'passed') return unknown
  if (sha(tested_sha)) proof.tested_sha = tested_sha
  if (sha(current_head_sha)) proof.current_head_sha = current_head_sha
  if (numberID(policy_revision)) proof.policy_revision = policy_revision
  if (shortText(checked_at) && Number.isFinite(Date.parse(checked_at))) proof.checked_at = checked_at
  if (numberID(ci_run_id) && typeof ci_attempt === 'number'
    && Number.isSafeInteger(ci_attempt) && ci_attempt > 0) {
    proof.ci_run_id = ci_run_id
    proof.ci_attempt = ci_attempt
    const url = `https://github.com/${repository}/actions/runs/${ci_run_id}/attempts/${ci_attempt}`
    if (value.url === url) proof.url = url
  }
  if (Array.isArray(checks) && checks.length && checks.length <= 32
    && checks.every(c => shortText(c?.name) && c.name.trim() === c.name && !/[\r\n]/u.test(c.name)
      && typeof c.state === 'string' && Object.hasOwn(checkLabels, c.state))
    && new Set(checks.map(c => c.name)).size === checks.length) {
    proof.checks = checks.map(({ name, state }) => ({ name, state }))
  }
  if (proof.scope === 'github_merge_group') {
    if (proof.tested_sha && proof.merge_group_sha && proof.tested_sha !== proof.merge_group_sha) {
      proof.state = proof.combination_state = 'stale'
    } else if (proof.state === 'passed' && (!proof.repository_id || !proof.queue_entry_id || !proof.merge_group_ref
      || !proof.merge_group_sha || proof.merge_group_sha === proof.current_head_sha
      || repos.some(f => f.base === proof.merge_group_sha))) return unknown
  } else if (proof.tested_sha && proof.current_head_sha && proof.tested_sha !== proof.current_head_sha) proof.state = 'stale'
  if (proof.state === 'passed' && (item.publication !== 'draft' || !proof.scope || !proof.url || !proof.tested_sha || !proof.current_head_sha || !proof.checked_at
    || !proof.policy_revision || !proof.checks?.every(c => c.state === 'passed'))) return unknown
  return proof
}

const identityKeys = [
  'repository', 'repository_id', 'scope', 'policy_revision', 'current_head_sha', 'tested_sha',
  'merge_group_sha', 'merge_group_ref', 'queue_entry_id', 'ci_run_id', 'ci_attempt',
] as const

// A combination only refers to named members of this same authorized plan
// response. Never infer a group by collecting every visible repository.
function combination(value: CrossRepository, anchor: DeliveryItem, allowed: DeliveryItem[]): CrossRepository {
  const required = value?.required === true
  const unknown = { state: 'unverified', required } as const
  const forbidden = { state: 'forbidden', required } as const
  const stale = { state: 'stale', required } as const
  if (!value || typeof value.required !== 'boolean' || typeof value.state !== 'string'
    || !Object.hasOwn(verificationLabels, value.state) || value.state === 'not_applicable') return unknown
  if (value.state === 'forbidden') return forbidden
  const { state, policy_revision, job, members } = value
  const incomplete = state === 'passed' ? unknown : { state, required }
  if (!members?.length || !digest(value.digest)) return incomplete
  const text = combinationText(members)
  if (!text || !numberID(policy_revision) || !value[confirmed]) return unknown
  if (anchor.verification?.policy_revision !== policy_revision || anchor.verification?.required !== required) return stale
  if (!members.some(m => m.task === anchor.task) || new Set(members.map(m => m.task)).size !== members.length) return unknown

  const projected: CombinationMember[] = []
  for (const member of members) {
    const visible = allowed.filter(item => item.task === member.task)
    const item = visible[0]
    if (!item || visible.length !== 1) return forbidden
    const proof = singleVerification(item)
    if (proof.state === 'forbidden') return forbidden
    if (item.run !== member.run || item.attempt !== member.attempt || item.manifest !== member.manifest
      || member.state !== proof.state || identityKeys.some(key => member[key] !== proof[key])) return stale
    if (!proof.scope || !proof.repository || !proof.repository_id || !item.manifest
      || !proof.policy_revision || !proof.current_head_sha || !proof.tested_sha || !proof.ci_run_id || !proof.ci_attempt) return unknown
    projected.push({
      task: item.task, run: item.run, attempt: item.attempt, manifest: item.manifest, state: proof.state,
      scope: proof.scope, repository: proof.repository, repository_id: proof.repository_id, policy_revision: proof.policy_revision,
      current_head_sha: proof.current_head_sha, tested_sha: proof.tested_sha, ci_run_id: proof.ci_run_id, ci_attempt: proof.ci_attempt,
      ...(proof.merge_group_sha && { merge_group_sha: proof.merge_group_sha }),
      ...(proof.merge_group_ref && { merge_group_ref: proof.merge_group_ref }),
      ...(proof.queue_entry_id && { queue_entry_id: proof.queue_entry_id }),
    })
  }
  if (value[confirmed] !== value.digest + text || projected.some(m => m.state === 'stale')) return stale
  if (new Set(projected.map(m => m.repository!.toLowerCase())).size !== projected.length) return unknown
  const expectedJob = 'lumo-combination-' + value.digest
  if (job && job !== expectedJob) return stale
  if (state === 'passed' && (!job || !numberID(value.job_id) || projected.some(m => m.state !== 'passed'))) return unknown
  return { state, required, policy_revision, digest: value.digest, members: projected, ...(job ? { job } : {}),
    ...(job && numberID(value.job_id) ? { job_id: value.job_id } : {}) }
}

export function codeVerification(item?: DeliveryItem, allowed: DeliveryItem[] = []): CandidateVerification {
  const proof = singleVerification(item)
  const group = item?.verification?.cross_repository
  if (item && group !== undefined && proof.state !== 'forbidden') {
    proof.cross_repository = combination(group, item, allowed)
  }
  return proof
}

export const verified = (proof: CandidateVerification) =>
  (proof.state === 'passed' && (!proof.cross_repository || proof.cross_repository.state === 'passed'))
  || proof.state === 'not_applicable'
