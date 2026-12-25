import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RequestIdentity } from './identity.ts'
import { DiffCommentConflict, type DiffAnnotator, type DiffComment } from '../../../shared/seam-contracts/diff-attribution.ts'
import { diffVersionDigest } from '../../session-log/src/diff-comments.ts'
import { SessionOwnerClient } from '../../../shared/session-owners.ts'
import { handleDiffCommentState } from './diff-comment-routes.ts'

export interface DiffReviewConfig { deploymentMode: string; sessionControlUrl: string; controlPlaneToken: string }
export const validReviewSession = (session: string) => /^[A-Za-z0-9._:@/-]{1,200}$/u.test(session) && !session.split('/').some(part => part === '..' || part === '.')
export async function authorizeReviewSession(identity: RequestIdentity, config: DiffReviewConfig, session: string): Promise<boolean> {
  if (config.deploymentMode === 'local') return true
  if (!config.sessionControlUrl || !config.controlPlaneToken) return false
  try {
    const owner = await new SessionOwnerClient(config.sessionControlUrl, config.controlPlaneToken).get(identity.realm, session)
    return owner.state === 'active' && owner.owner_user_id === identity.userId && owner.realm === identity.realm
      && (identity.projectId === undefined || owner.project_id === identity.projectId)
  } catch { return false }
}
export async function reviewJSON(req: IncomingMessage, limit = 16_384): Promise<Record<string, unknown>> {
  let bytes = 0; const parts: Buffer[] = []
  for await (const part of req) { const buffer = Buffer.from(part); bytes += buffer.length; if (bytes > limit) throw new Error('请求过大'); parts.push(buffer) }
  const value: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请求格式无效')
  return value as Record<string, unknown>
}

export async function handleDiffReviewRoute(req: IncomingMessage, res: ServerResponse, identity: RequestIdentity,
  config: DiffReviewConfig, annotator?: DiffAnnotator): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://lumo.local')
  const state = url.pathname === '/lumo/api/diff-review/comments/state'
  if (!state && url.pathname !== '/lumo/api/diff-review' && url.pathname !== '/lumo/api/diff-review/comments') return false
  const write = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
  const adding = url.pathname.endsWith('/comments') && req.method === 'POST'
  if (state ? req.method !== 'GET' && req.method !== 'POST' : !adding && (req.method !== 'GET' || url.pathname.endsWith('/comments'))) { write(405, { error: '请求方法不支持' }); return true }
  const session = url.searchParams.get('session') ?? ''
  if (url.searchParams.getAll('session').length !== 1 || !validReviewSession(session)) { write(400, { error: '请提供有效的会话 ID' }); return true }
  if (!annotator) { write(503, { error: '代码变更记录服务尚未就绪' }); return true }
  if (!await authorizeReviewSession(identity, config, session)) { write(403, { error: '无法确认此会话的访问权限' }); return true }
  if (state) { await handleDiffCommentState(req, identity, session, annotator, write); return true }
  if (adding) {
    if (!annotator.comments) { write(503, { error: '持久化评论服务尚未就绪' }); return true }
    let input: Record<string, unknown>
    try { input = await reviewJSON(req) } catch { write(400, { error: '评论请求无效' }); return true }
    if (Object.keys(input).some(key => !['id', 'entry_seq', 'call_id', 'file', 'version_digest', 'text', 'side', 'line'].includes(key))
      || typeof input.id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(input.id)
      || !Number.isSafeInteger(input.entry_seq) || typeof input.version_digest !== 'string' || !/^[a-f0-9]{64}$/u.test(input.version_digest)
      || typeof input.text !== 'string' || !input.text.trim() || input.text.length > 4000 || input.text.includes('\0')) {
      write(400, { error: '评论必须包含有效版本与 1–4000 字正文' }); return true
    }
    try {
      const entry = (await annotator.query(session)).find(row => row.seq === input.entry_seq && row.call_id === input.call_id && row.file === input.file)
      if (!entry || diffVersionDigest(entry) !== input.version_digest) { write(409, { error: '变更版本已失效，请重新读取后评论' }); return true }
      if (input.line !== undefined || input.side !== undefined) {
        if ((input.side !== 'before' && input.side !== 'after') || !Number.isSafeInteger(input.line)
          || Number(input.line) < 1 || Number(input.line) > entry[input.side].split('\n').length || entry[input.side] === '') {
          write(400, { error: '评论行号不在此版本中' }); return true
        }
      }
      const comment: DiffComment = { id: input.id, realm: identity.realm, session_id: session, author_id: identity.userId, created_at: Date.now(),
        entry_seq: entry.seq, call_id: entry.call_id, file: entry.file, version_digest: input.version_digest, text: input.text.trim(),
        ...(input.side ? { side: input.side as 'before' | 'after', line: Number(input.line) } : {}) }
      write(201, { comment: await annotator.comments.add(comment) })
    } catch (error) { write(error instanceof DiffCommentConflict ? 409 : 503, { error: error instanceof DiffCommentConflict ? '评论请求与已保存内容冲突' : '评论未能保存，请使用相同请求重试' }) }
    return true
  }
  try {
    const entries = (await annotator.query(session)).map(row => ({ ...row, version_digest: diffVersionDigest(row) }))
    const comments = await annotator.comments?.list(identity.realm, session) ?? []
    write(200, { session_ref: session, entries, comments, comments_enabled: !!annotator.comments, comment_state_enabled: !!annotator.comments?.change && !!annotator.comments?.history })
  } catch { write(503, { error: '会话变更记录暂不可读，请稍后重试' }) }
  return true
}
