import type { IncomingMessage } from 'node:http'
import { DiffCommentConflict, type DiffAnnotator } from '../../../shared/seam-contracts/diff-attribution.ts'
import { diffVersionDigest } from '../../session-log/src/diff-comments.ts'
import { commentUUID } from '../../session-log/src/diff-comment-state.ts'
import type { RequestIdentity } from './identity.ts'
import { reviewJSON } from './diff-review-routes.ts'

/** Called only after the enclosing route has verified current session ownership. */
export async function handleDiffCommentState(req: IncomingMessage, identity: RequestIdentity, session: string, annotator: DiffAnnotator,
  write: (status: number, value: unknown) => void): Promise<void> {
  const store = annotator.comments
  if (!store?.change || !store.history) { write(503, { error: '评论状态服务尚未就绪' }); return }
  if (req.method === 'GET') {
    const params = new URL(req.url!, 'http://lumo.local').searchParams, id = params.get('comment')
    if (params.getAll('comment').length !== 1 || !commentUUID(id)) { write(400, { error: '请提供有效评论 ID' }); return }
    try {
      const comment = (await store.list(identity.realm, session)).find(row => row.id === id)
      if (!comment) { write(404, { error: '评论不存在或已超出可读范围' }); return }
      write(200, { session_ref: session, comment_id: id, history: await store.history(identity.realm, session, id) })
    } catch { write(503, { error: '评论状态历史暂不可读' }) }
    return
  }
  let input: Record<string, unknown>
  try { input = await reviewJSON(req) } catch { write(400, { error: '评论状态请求无效' }); return }
  if (Object.keys(input).some(key => !['id', 'comment_id', 'version_digest', 'expected_revision', 'status'].includes(key))
    || !commentUUID(input.id) || !commentUUID(input.comment_id) || typeof input.version_digest !== 'string' || !/^[a-f0-9]{64}$/u.test(input.version_digest)
    || !Number.isSafeInteger(input.expected_revision) || Number(input.expected_revision) < 0 || Number(input.expected_revision) >= 1000
    || input.status !== 'open' && input.status !== 'resolved') { write(400, { error: '评论状态必须包含有效版本、修订号和处理状态' }); return }
  try {
    const comment = (await store.list(identity.realm, session)).find(row => row.id === input.comment_id)
    const entry = comment && (await annotator.query(session)).find(row => row.seq === comment.entry_seq && row.call_id === comment.call_id && row.file === comment.file)
    if (!comment || !entry || entry.session_id !== session || comment.version_digest !== input.version_digest || diffVersionDigest(entry) !== input.version_digest) {
      write(409, { error: '评论所属变更版本已失效，请重新读取；历史评论仍可查看' }); return
    }
    const resolution = await store.change({ id: input.id, realm: identity.realm, session_id: session, comment_id: input.comment_id, version_digest: input.version_digest,
      expected_revision: Number(input.expected_revision), status: input.status, author_id: identity.userId, created_at: Date.now() })
    write(200, { session_ref: session, comment_id: comment.id, resolution })
  } catch (error) {
    write(error instanceof DiffCommentConflict ? 409 : 503, { error: error instanceof DiffCommentConflict ? error.message : '评论状态未能保存，请使用相同请求重试' })
  }
}
