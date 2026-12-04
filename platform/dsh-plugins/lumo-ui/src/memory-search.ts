import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AuthenticatedKnowledgeQuery, KnowledgeQueryPrincipal } from '../../../shared/seam-contracts/knowledge.ts'
import { memoryContentDigest, type MemoryRankHit } from '../../../shared/seam-contracts/knowledge-memory.ts'
import type { UpstreamResult } from './upstream-result.ts'

export interface SearchableMemory {
  id: string; realm: string; project_id: string; space_id: string; task_id: string; run_id: string
  title: string; text: string; state: 'published'; revision: number; source_sha256: string
  artifact_id?: string; reviewed_by?: string; expires_at?: string
}
interface SearchOptions {
  principal: KnowledgeQueryPrincipal; projectId: string; query: string; taskId?: string; limit: number
  governance(path: string, method?: string, body?: Buffer): Promise<UpstreamResult>
  rankMemories?: AuthenticatedKnowledgeQuery['rankMemories']
  signal: AbortSignal
}
class SearchFailure extends Error { constructor(readonly status: number, message: string) { super(message) } }
const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase().trim()
function keywordScore(query: string, memory: SearchableMemory): number {
  const q = normalize(query), text = normalize(`${memory.title}\n${memory.text}`)
  if (text.includes(q)) return 1
  const terms = [...new Set(q.match(/[\p{L}\p{N}]+/gu) ?? [])]
  return terms.length ? terms.filter(term => text.includes(term)).length / terms.length * .8 : 0
}
function parseMemories(data: unknown, principal: KnowledgeQueryPrincipal, projectId: string): SearchableMemory[] {
  if (!data || typeof data !== 'object' || !Array.isArray((data as { memories?: unknown }).memories)) throw new SearchFailure(502, 'invalid memory authority response')
  const memories = (data as { memories: SearchableMemory[] }).memories
  if (memories.some(m => !m || m.realm !== principal.realm || m.project_id !== projectId || m.state !== 'published'
    || typeof m.id !== 'string' || typeof m.task_id !== 'string' || typeof m.run_id !== 'string' || typeof m.space_id !== 'string'
    || typeof m.title !== 'string' || typeof m.text !== 'string' || Buffer.byteLength(m.text) > 16384 || !/^[a-f0-9]{64}$/u.test(m.source_sha256)
    || !Number.isSafeInteger(m.revision) || m.revision < 1)) throw new SearchFailure(502, 'memory authority scope or content mismatch')
  return memories
}
function sameMemorySnapshot(before: SearchableMemory, current: SearchableMemory): boolean {
  return before.id === current.id && before.revision === current.revision && before.source_sha256 === current.source_sha256
    && before.task_id === current.task_id && before.run_id === current.run_id && before.space_id === current.space_id && before.artifact_id === current.artifact_id
    && memoryContentDigest(before) === memoryContentDigest(current)
}
async function authority(options: SearchOptions, path: string, method = 'GET', body?: unknown): Promise<unknown> {
  options.signal.throwIfAborted()
  const result = await options.governance(path, method, body === undefined ? undefined : Buffer.from(JSON.stringify(body)))
  options.signal.throwIfAborted()
  if (!result.ok) throw new SearchFailure(result.status || 502, '当前记忆访问未获授权或治理服务不可用')
  return result.data
}

/** The scan bound is explicit in the response. Paging through empty ACL-filtered
 * pages avoids mistaking the first storage page for the authorized corpus. */
export async function searchProjectMemories(options: SearchOptions) {
  const base = `/v1/projects/${encodeURIComponent(options.projectId)}/memories`
  const candidates = new Map<string, SearchableMemory>(), cursors = new Set<string>()
  let cursor = '', truncated = false
  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({ state: 'published', limit: '100', ...(cursor ? { cursor } : {}) })
    const raw = await authority(options, `${base}?${params}`)
    const rows = parseMemories(raw, options.principal, options.projectId)
    const next = (raw as { next_cursor?: unknown }).next_cursor
    if (typeof next !== 'string') throw new SearchFailure(502, 'invalid memory pagination')
    for (const row of rows) { if (candidates.size >= 200 && !candidates.has(row.id)) { truncated = true; break }; candidates.set(row.id, row) }
    if (!next || candidates.size >= 200) { truncated ||= next !== ''; break }
    if (cursors.has(next)) throw new SearchFailure(502, 'memory pagination did not advance')
    cursors.add(next); cursor = next
    if (page === 9) truncated = true
  }
  const snapshots = [...candidates.values()], semantic = new Map<string, number>()
  let semanticStatus: 'available' | 'unavailable' = options.rankMemories ? 'available' : 'unavailable'
  if (options.rankMemories && snapshots.length) {
    try {
      for (let offset = 0; offset < snapshots.length; offset += 25) {
        options.signal.throwIfAborted()
        const pending = snapshots.slice(offset, offset + 25)
        // A multi-page scan can outlive a revocation. Reauthorize immediately
        // before sending any body to the embedding service as well as afterward.
        const checked = parseMemories(await authority(options, `${base}/resolve`, 'POST', { candidates: pending.map(m => ({ id: m.id, revision: m.revision })) }), options.principal, options.projectId)
        const batch = checked.filter(m => pending.some(before => sameMemorySnapshot(before, m)))
        if (!batch.length) continue
        const hits = await options.rankMemories(options.principal, { projectId: options.projectId, text: options.query,
          candidates: batch.map(m => ({ id: m.id, revision: m.revision, spaceId: m.space_id, title: m.title, text: m.text })) }, options.signal)
        if (!Array.isArray(hits)) throw new Error('invalid memory rank response')
        for (const hit of hits as MemoryRankHit[]) {
          const m = batch.find(m => m.id === hit.id)
          if (m && m.revision === hit.revision && memoryContentDigest(m) === hit.contentDigest && Number.isFinite(hit.score) && hit.score >= -1 && hit.score <= 1) semantic.set(m.id, hit.score)
        }
      }
    } catch { options.signal.throwIfAborted(); semantic.clear(); semanticStatus = 'unavailable' }
  }
  const ranked = snapshots.map(memory => {
    const keyword = keywordScore(options.query, memory), score = semantic.get(memory.id), related = memory.task_id === options.taskId
    const matched: Array<'keyword' | 'semantic' | 'task'> = []
    if (keyword > 0) matched.push('keyword')
    if (score !== undefined && score >= .25) matched.push('semantic')
    if (related) matched.push('task')
    return { memory, retrieval: { matched_by: matched, keyword_score: keyword, ...(score === undefined ? {} : { semantic_score: score }), task_related: related,
      score: keyword * .45 + Math.max(0, score ?? 0) * .5 + (related ? .05 : 0) } }
  }).filter(row => row.retrieval.matched_by.length > 0)
    .sort((a, b) => b.retrieval.score - a.retrieval.score || a.memory.id.localeCompare(b.memory.id))
  // These larger batches only select candidates. A later batch can revoke an
  // earlier hit, so they must never serve as the final authorization for text.
  const resolve = async (rows: typeof ranked) => {
    const refs = rows.map(row => ({ id: row.memory.id, revision: row.memory.revision }))
    const raw = await authority(options, `${base}/resolve`, 'POST', { candidates: refs })
    return parseMemories(raw, options.principal, options.projectId).filter(m => {
      const before = candidates.get(m.id)
      return refs.some(ref => ref.id === m.id && ref.revision === m.revision) && before && sameMemorySnapshot(before, m)
        && (!m.expires_at || new Date(m.expires_at).getTime() > Date.now())
    })
  }
  const eligible = new Set<string>()
  for (let offset = 0; offset < ranked.length; offset += 100) {
    for (const m of await resolve(ranked.slice(offset, offset + 100))) eligible.add(m.id)
  }
  // The entire displayed set fits in one resolve request. Use only this fresh
  // response, without filling holes from earlier batches or issuing more awaits.
  const selected = ranked.filter(row => eligible.has(row.memory.id)).slice(0, Math.min(50, options.limit))
  const current = new Map<string, SearchableMemory>()
  if (selected.length) for (const m of await resolve(selected)) current.set(m.id, m)
  const memories = ranked.flatMap(row => {
    const m = current.get(row.memory.id)
    return m && (!m.expires_at || new Date(m.expires_at).getTime() > Date.now()) ? [{ ...m, retrieval: row.retrieval, citation: { memory_id: m.id, revision: m.revision, task_id: m.task_id, run_id: m.run_id,
      ...(m.artifact_id ? { artifact_id: m.artifact_id } : {}), source_sha256: m.source_sha256, reviewed_by: m.reviewed_by ?? '' } }] : []
  }).slice(0, options.limit)
  const conflicts: Array<{ memory_ids: string[]; reason: string; status: 'needs_authorized_review' }> = []
  for (let i = 0; i < memories.length; i++) for (let j = i + 1; j < memories.length; j++) {
    const a = memories[i]!, b = memories[j]!
    if (normalize(a.title) === normalize(b.title) && normalize(a.text) !== normalize(b.text)) conflicts.push({ memory_ids: [a.id,b.id], reason: '同一主题存在不同的已审核陈述，请对照各自来源；此提示不判定哪项结论正确。', status: 'needs_authorized_review' })
  }
  return { memories, conflicts, semantic_status: semanticStatus, searched_candidates: snapshots.length, truncated, next_cursor: '' }
}

export async function handleMemorySearch(req: IncomingMessage, res: ServerResponse, deps: {
  principal: KnowledgeQueryPrincipal
  governance: SearchOptions['governance']
  knowledge?: AuthenticatedKnowledgeQuery
  writeJson(res: ServerResponse, status: number, body: unknown): void
}): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://local'), match = url.pathname.match(/^\/lumo\/api\/projects\/([A-Za-z0-9_.:-]{1,160})\/memories\/search$/u)
  if (!match) return false
  if (req.method !== 'GET') { deps.writeJson(res,405,{ error: 'method not allowed' }); return true }
  const query = url.searchParams.get('q')?.trim() ?? '', taskId = url.searchParams.get('task_id') ?? undefined, limit = Number(url.searchParams.get('limit') ?? 20)
  const valid = [...url.searchParams.keys()].every(key => ['q','task_id','limit'].includes(key) && url.searchParams.getAll(key).length === 1)
  if (!valid || !query || query.length > 500 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50 || taskId !== undefined && !/^[A-Za-z0-9_.:-]{1,160}$/u.test(taskId)) {
    deps.writeJson(res,400,{ error: 'invalid memory search query' }); return true
  }
  const controller = new AbortController(), stop = () => controller.abort()
  req.once('aborted',stop)
  const timer = setTimeout(() => controller.abort(),60_000)
  try {
    const result = await searchProjectMemories({ principal: deps.principal, projectId: match[1]!, query, ...(taskId === undefined ? {} : { taskId }), limit,
      governance: deps.governance, rankMemories: deps.knowledge?.rankMemories?.bind(deps.knowledge), signal: controller.signal })
    deps.writeJson(res,200,result)
  } catch (error) { deps.writeJson(res,error instanceof SearchFailure ? error.status : controller.signal.aborted ? 504 : 502,{ error: error instanceof SearchFailure ? error.message : '记忆检索未完成，请重试' }) }
  finally { clearTimeout(timer); req.off('aborted',stop) }
  return true
}
