import { DiffCommentConflict, type DiffComment, type DiffCommentChange, type DiffCommentResolution } from '../../../shared/seam-contracts/diff-attribution.ts'

export const commentUUID = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(value)
export function validateCommentChange(change: DiffCommentChange): void {
  if (!commentUUID(change.id) || !commentUUID(change.comment_id) || !/^[a-f0-9]{64}$/u.test(change.version_digest)
    || !Number.isSafeInteger(change.expected_revision) || change.expected_revision < 0 || change.expected_revision >= 1000
    || !['open', 'resolved'].includes(change.status) || !change.author_id || !change.realm || !change.session_id
    || !Number.isSafeInteger(change.created_at) || change.created_at < 0) throw new Error('Invalid comment state change')
}
export function commentResolution(change: DiffCommentChange): DiffCommentResolution {
  return { id: change.id, revision: change.expected_revision + 1, status: change.status, author_id: change.author_id, created_at: change.created_at }
}
export function sameCommentChange(a: DiffCommentChange, b: DiffCommentChange): boolean {
  const fields = (row: DiffCommentChange) => [row.id, row.realm, row.session_id, row.comment_id, row.version_digest, row.expected_revision, row.status, row.author_id]
  return JSON.stringify(fields(a)) === JSON.stringify(fields(b))
}
export function checkCommentChange(comment: DiffComment, current: DiffCommentResolution | undefined, change: DiffCommentChange): void {
  if (comment.id !== change.comment_id || comment.realm !== change.realm || comment.session_id !== change.session_id
    || comment.version_digest !== change.version_digest || (current?.revision ?? 0) !== change.expected_revision
    || (current?.status ?? 'open') === change.status) throw new DiffCommentConflict()
}
