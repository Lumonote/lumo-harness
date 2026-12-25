import type pg from 'pg'
import { DiffCommentConflict, type DiffComment, type DiffCommentChange, type DiffCommentStore } from '../../../shared/seam-contracts/diff-attribution.ts'
import { sameComment } from './diff-comments.ts'
import { checkCommentChange, commentResolution, commentUUID, sameCommentChange, validateCommentChange } from './diff-comment-state.ts'

export const DIFF_COMMENTS_DDL = `
CREATE TABLE IF NOT EXISTS session_diff_comments (
  realm TEXT NOT NULL, session_ref TEXT NOT NULL, id TEXT NOT NULL,
  author_id TEXT NOT NULL, version_digest TEXT NOT NULL, payload TEXT NOT NULL,
  created_at BIGINT NOT NULL, PRIMARY KEY (realm, session_ref, id)
);
CREATE TABLE IF NOT EXISTS session_diff_comment_changes (
  realm TEXT NOT NULL, session_ref TEXT NOT NULL, comment_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 1000), id TEXT NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY (realm, session_ref, comment_id, revision),
  UNIQUE (realm, session_ref, comment_id, id),
  FOREIGN KEY (realm, session_ref, comment_id) REFERENCES session_diff_comments(realm, session_ref, id)
);
`

/** The parent comment row serializes state changes; immutable history is the source of truth. */
export class PgDiffCommentStore implements DiffCommentStore {
  constructor(private readonly pool: pg.Pool) {}
  async list(realm: string, session: string): Promise<DiffComment[]> {
    const result = await this.pool.query<{payload: string; change: string | null}>(`
      SELECT recent.payload, state.payload AS change FROM
        (SELECT payload,created_at,id FROM session_diff_comments WHERE realm=$1 AND session_ref=$2
         ORDER BY created_at DESC,id DESC LIMIT 1000) recent
      LEFT JOIN LATERAL (SELECT payload FROM session_diff_comment_changes
        WHERE realm=$1 AND session_ref=$2 AND comment_id=recent.id ORDER BY revision DESC LIMIT 1) state ON true
      ORDER BY recent.created_at,recent.id`, [realm, session])
    return result.rows.map(row => ({ ...JSON.parse(row.payload) as DiffComment,
      ...(row.change ? { resolution: commentResolution(JSON.parse(row.change) as DiffCommentChange) } : {}) }))
  }
  async add(comment: DiffComment): Promise<DiffComment> {
    if (!commentUUID(comment.id) || comment.resolution) throw new Error('Invalid comment identity')
    await this.pool.query(`INSERT INTO session_diff_comments(realm,session_ref,id,author_id,version_digest,payload,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(realm,session_ref,id) DO NOTHING`,
    [comment.realm, comment.session_id, comment.id, comment.author_id, comment.version_digest, JSON.stringify(comment), comment.created_at])
    const result = await this.pool.query<{payload: string}>(`SELECT payload FROM session_diff_comments WHERE realm=$1 AND session_ref=$2 AND id=$3`, [comment.realm, comment.session_id, comment.id])
    const saved = JSON.parse(result.rows[0]!.payload) as DiffComment
    if (!sameComment(saved, comment)) throw new DiffCommentConflict('Comment retry differs from its saved version')
    return saved
  }
  async history(realm: string, session: string, commentId: string) {
    const rows = await this.pool.query<{payload: string}>(`SELECT payload FROM session_diff_comment_changes
      WHERE realm=$1 AND session_ref=$2 AND comment_id=$3 ORDER BY revision`, [realm, session, commentId])
    return rows.rows.map(row => commentResolution(JSON.parse(row.payload) as DiffCommentChange))
  }
  async change(change: DiffCommentChange) {
    validateCommentChange(change)
    const client = await this.pool.connect(), scope = [change.realm, change.session_id, change.comment_id]
    try {
      await client.query('BEGIN')
      const parent = await client.query<{payload: string}>(`SELECT payload FROM session_diff_comments WHERE realm=$1 AND session_ref=$2 AND id=$3 FOR UPDATE`, scope)
      if (!parent.rows[0]) throw new DiffCommentConflict()
      const prior = await client.query<{payload: string}>(`SELECT payload FROM session_diff_comment_changes WHERE realm=$1 AND session_ref=$2 AND comment_id=$3 AND id=$4`, [...scope, change.id])
      if (prior.rows[0]) {
        const saved = JSON.parse(prior.rows[0].payload) as DiffCommentChange
        if (!sameCommentChange(saved, change)) throw new DiffCommentConflict()
        await client.query('COMMIT')
        return commentResolution(saved)
      }
      const current = await client.query<{payload: string}>(`SELECT payload FROM session_diff_comment_changes WHERE realm=$1 AND session_ref=$2 AND comment_id=$3 ORDER BY revision DESC LIMIT 1`, scope)
      checkCommentChange(JSON.parse(parent.rows[0].payload) as DiffComment, current.rows[0] ? commentResolution(JSON.parse(current.rows[0].payload) as DiffCommentChange) : undefined, change)
      await client.query(`INSERT INTO session_diff_comment_changes(realm,session_ref,comment_id,revision,id,payload) VALUES($1,$2,$3,$4,$5,$6)`,
        [...scope, change.expected_revision + 1, change.id, JSON.stringify(change)])
      await client.query('COMMIT')
      return commentResolution(change)
    } catch (error) { await client.query('ROLLBACK'); throw error }
    finally { client.release() }
  }
}
