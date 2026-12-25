import { createHash } from 'node:crypto'

/** Host-supplied, already authorized published snapshots. A rank result is never
 * permission to read: the caller must resolve every reference at Governance. */
export interface MemoryRankCandidate {
  id: string
  revision: number
  spaceId: string
  title: string
  text: string
}
export interface MemoryRankRequest {
  realm: string
  userId: string
  roles: string[]
  projectId: string
  text: string
  candidates: MemoryRankCandidate[]
}
export interface MemoryRankHit { id: string; revision: number; contentDigest: string; score: number }
export interface KnowledgeMemoryRanker { rankMemoryCandidates(request: MemoryRankRequest): Promise<MemoryRankHit[]> }
export type AuthenticatedMemoryRankRequest = Omit<MemoryRankRequest, 'realm' | 'userId' | 'roles'>

export function memoryContentDigest(candidate: Pick<MemoryRankCandidate, 'title' | 'text'>): string {
  return createHash('sha256').update(JSON.stringify([candidate.title, candidate.text])).digest('hex')
}

export function assertMemoryRankRequest(value: unknown): asserts value is MemoryRankRequest {
  const id = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/u.test(v)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('invalid memory rank request')
  const q = value as Partial<MemoryRankRequest>
  if (!id(q.realm) || !id(q.userId) || !id(q.projectId) || !Array.isArray(q.roles) || !q.roles.length || q.roles.length > 32 || !q.roles.every(id)
    || typeof q.text !== 'string' || !q.text.trim() || q.text.length > 500 || !Array.isArray(q.candidates) || q.candidates.length > 25) throw new TypeError('invalid memory rank scope or bounds')
  const seen = new Set<string>()
  for (const c of q.candidates) {
    if (!c || !id(c.id) || seen.has(c.id) || !id(c.spaceId) || !Number.isSafeInteger(c.revision) || c.revision < 1
      || typeof c.title !== 'string' || !c.title || [...c.title].length > 240 || typeof c.text !== 'string' || !c.text || Buffer.byteLength(c.text) > 16384) throw new TypeError('invalid memory rank candidate')
    seen.add(c.id)
  }
}
