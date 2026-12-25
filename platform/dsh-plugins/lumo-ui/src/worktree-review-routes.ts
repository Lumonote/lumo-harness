import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WorktreeLeaseSeam } from '../../../shared/seam-contracts/worktree-lease.ts'
import type { RequestIdentity } from './identity.ts'
import { authorizeReviewSession, validReviewSession, type DiffReviewConfig } from './diff-review-routes.ts'

/** Discovery is a proposal read. Artifact upload/publication remains on the
 * existing contributor-authorized task endpoints; no review permit is issued. */
export async function handleWorktreeReviewRoute(req: IncomingMessage, res: ServerResponse, identity: RequestIdentity,
  config: DiffReviewConfig, worktrees?: WorktreeLeaseSeam): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://lumo.local')
  if (url.pathname !== '/lumo/api/worktree-review') return false
  const write = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
  if (req.method !== 'GET') { write(405, { error: '工作区成果仅支持读取；归档请使用任务产物入口' }); return true }
  const session = url.searchParams.get('session') ?? '', digest = url.searchParams.get('digest')
  if (url.searchParams.getAll('session').length !== 1 || !validReviewSession(session) || url.searchParams.getAll('digest').length > 1
    || digest !== null && !/^[a-f0-9]{64}$/u.test(digest)) { write(400, { error: '无效的会话或成果版本' }); return true }
  if (!await authorizeReviewSession(identity, config, session)) { write(403, { error: '无权查看此会话的工作区成果' }); return true }
  if (!worktrees?.results) { write(503, { error: '此节点尚未装配工作区成果服务' }); return true }
  try {
    const results = await worktrees.results(identity.realm, session, identity.projectId)
    if (digest) {
      const result = results.find(row => row.digest === digest)
      if (!result) { write(409, { error: '成果版本不可用，请重新读取' }); return true }
      write(200, { kind: 'lumo-worktree-proposal-v1', review_status: 'unreviewed', session_ref: session, result,
        review_requirement: '这是整次执行的变更提案，不是已批准的受控仓库结果。归档、评论或发布提案文件不会批准源代码；合入前仍需既有独立审核。' })
    } else write(200, { session_ref: session, results })
  } catch { write(503, { error: '工作区成果暂不可读；保留现场后再重试' }) }
  return true
}
