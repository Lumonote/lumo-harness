import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RequestIdentity } from './identity.ts'
import type { DiffAnnotator } from '../../../shared/seam-contracts/diff-attribution.ts'
import { SessionOwnerClient } from '../../../shared/session-owners.ts'

export async function handleDiffReviewRoute(req: IncomingMessage, res: ServerResponse, identity: RequestIdentity,
  config: { deploymentMode: string; sessionControlUrl: string; controlPlaneToken: string }, annotator?: DiffAnnotator): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://lumo.local')
  if (url.pathname !== '/lumo/api/diff-review') return false
  const write = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
  if (req.method !== 'GET') { write(405, { error: '只支持读取变更记录' }); return true }
  const session = url.searchParams.get('session') ?? ''
  if (url.searchParams.getAll('session').length !== 1 || !/^[A-Za-z0-9._:@/-]{1,200}$/u.test(session) || session.split('/').some(part => part === '..' || part === '.')) {
    write(400, { error: '请提供有效的会话 ID' }); return true
  }
  if (!annotator) { write(503, { error: '代码变更记录服务尚未就绪' }); return true }
  if (config.deploymentMode !== 'local') {
    if (!config.sessionControlUrl || !config.controlPlaneToken) { write(503, { error: '会话权限服务尚未配置' }); return true }
    try {
      const owner = await new SessionOwnerClient(config.sessionControlUrl, config.controlPlaneToken).get(identity.realm, session)
      if (owner.state !== 'active' || owner.owner_user_id !== identity.userId || owner.realm !== identity.realm || identity.projectId !== undefined && owner.project_id !== identity.projectId) {
        write(403, { error: '无权查看此会话的代码变更' }); return true
      }
    } catch { write(403, { error: '无法确认此会话的访问权限' }); return true }
  }
  try { write(200, { session_ref: session, entries: await annotator.query(session) }) }
  catch { write(503, { error: '会话变更记录暂不可读，请稍后重试' }) }
  return true
}
