import type pg from 'pg'
import { assertMemoryRankRequest, memoryContentDigest, type MemoryRankHit, type MemoryRankRequest } from '../../../shared/seam-contracts/knowledge-memory.ts'
import type { EmbeddingClient } from './embedding.ts'

/** This rebuildable cache contains no memory body and is not part of ordinary
 * source, vector, graph or library queries. There is no enumerate/read API. */
export const MEMORY_VECTOR_DDL = `
CREATE TABLE IF NOT EXISTS knowledge_memory_vectors (
 realm TEXT NOT NULL, project_id TEXT NOT NULL, memory_id TEXT NOT NULL,
 revision BIGINT NOT NULL, content_digest TEXT NOT NULL, embedding_model TEXT NOT NULL,
 vector DOUBLE PRECISION[] NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(realm,project_id,memory_id,embedding_model)
);`

function validVector(value: unknown, dimension: number): value is number[] {
  return Array.isArray(value) && value.length === dimension && value.every(Number.isFinite) && value.some(x => x !== 0)
}
function cosine(a: number[], b: number[]): number {
  let dot = 0, aa = 0, bb = 0
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; aa += a[i]! * a[i]!; bb += b[i]! * b[i]! }
  const value = dot / Math.sqrt(aa * bb)
  if (!Number.isFinite(value)) throw new Error('embedding vector magnitude is invalid')
  return Math.max(-1, Math.min(1, value))
}

/** The caller supplies every candidate's exact current content. Cache matches
 * require realm/project/id/revision/content/model; stale rows cannot add hits. */
export async function rankMemoryCandidates(pool: pg.Pool, embedding: EmbeddingClient, model: string, request: MemoryRankRequest): Promise<MemoryRankHit[]> {
  assertMemoryRankRequest(request)
  if (!request.candidates.length) return []
  const cached = await pool.query<{ memory_id: string; revision: string; content_digest: string; vector: number[] }>(
    `SELECT memory_id,revision,content_digest,vector FROM knowledge_memory_vectors WHERE realm=$1 AND project_id=$2 AND embedding_model=$3 AND memory_id=ANY($4::text[])`,
    [request.realm, request.projectId, model, request.candidates.map(c => c.id)],
  )
  const vectors = new Map<string, number[]>(), digests = new Map(request.candidates.map(c => [c.id, memoryContentDigest(c)]))
  for (const row of cached.rows) {
    const candidate = request.candidates.find(c => c.id === row.memory_id)
    if (candidate?.revision === Number(row.revision) && digests.get(row.memory_id) === row.content_digest && validVector(row.vector, embedding.dimension)) vectors.set(row.memory_id, row.vector)
  }
  const missing = request.candidates.filter(c => !vectors.has(c.id))
  const embedded = await embedding.embed([request.text, ...missing.map(c => `${c.title}\n${c.text}`)])
  if (embedded.length !== missing.length + 1 || !embedded.every(v => validVector(v, embedding.dimension))) throw new Error('memory embedding returned invalid vectors')
  for (let i = 0; i < missing.length; i++) {
    const c = missing[i]!, vector = embedded[i + 1]!
    vectors.set(c.id, vector)
    await pool.query(`INSERT INTO knowledge_memory_vectors(realm,project_id,memory_id,revision,content_digest,embedding_model,vector)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(realm,project_id,memory_id,embedding_model) DO UPDATE
      SET revision=EXCLUDED.revision,content_digest=EXCLUDED.content_digest,vector=EXCLUDED.vector,updated_at=now()
      WHERE knowledge_memory_vectors.revision <= EXCLUDED.revision`, [request.realm, request.projectId, c.id, c.revision, digests.get(c.id), model, vector])
  }
  return request.candidates.map(c => ({ id: c.id, revision: c.revision, contentDigest: digests.get(c.id)!, score: cosine(embedded[0]!, vectors.get(c.id)!) }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
}
