export const DIFF_RECORD = 'plugin:lumo/diff-attribution' as const
export interface AttributedDiff {
  version: 1
  session_id: string
  agent_id: string
  model_id: string
  provider_id: string
  call_id: string
  tool: string
  file: string
  before: string
  after: string
  source: 'file-snapshot' | 'tool-edit'
}
export interface DiffReviewEntry extends AttributedDiff { seq: number; time: number; version_digest?: string }
export interface DiffComment {
  id: string; realm: string; session_id: string; author_id: string; created_at: number
  entry_seq: number; call_id: string; file: string; version_digest: string; text: string
  side?: 'before' | 'after'; line?: number
  resolution?: DiffCommentResolution
}
export interface DiffCommentResolution {
  id: string; revision: number; status: 'open' | 'resolved'; author_id: string; created_at: number
}
export interface DiffCommentChange {
  id: string; realm: string; session_id: string; comment_id: string; version_digest: string
  expected_revision: number; status: 'open' | 'resolved'; author_id: string; created_at: number
}
export class DiffCommentConflict extends Error {
  constructor(message = '评论状态已变化，请重新读取后操作') { super(message); this.name = 'DiffCommentConflict' }
}
/** A separate append-only review stream; comments never impersonate agent edits. */
export interface DiffCommentStore {
  list(realm: string, session: string): Promise<DiffComment[]>
  add(comment: DiffComment): Promise<DiffComment>
  change?(change: DiffCommentChange): Promise<DiffCommentResolution>
  history?(realm: string, session: string, commentId: string): Promise<DiffCommentResolution[]>
}
export interface DiffAnnotator {
  query(session: string): Promise<DiffReviewEntry[]>
  comments?: DiffCommentStore
}

export function parseAttributedDiff(value: unknown): AttributedDiff {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid diff attribution')
  const row = value as AttributedDiff
  if (row.version !== 1 || !['session_id', 'agent_id', 'model_id', 'provider_id', 'call_id', 'tool', 'file'].every(key => typeof row[key as keyof AttributedDiff] === 'string' && String(row[key as keyof AttributedDiff]).length > 0 && String(row[key as keyof AttributedDiff]).length <= 1024)
    || typeof row.before !== 'string' || typeof row.after !== 'string' || row.before.length > 128_000 || row.after.length > 128_000 || !['file-snapshot', 'tool-edit'].includes(row.source)) throw new Error('Invalid diff attribution fields')
  return { version: 1, session_id: row.session_id, agent_id: row.agent_id, model_id: row.model_id,
    provider_id: row.provider_id, call_id: row.call_id, tool: row.tool, file: row.file,
    before: row.before, after: row.after, source: row.source }
}
