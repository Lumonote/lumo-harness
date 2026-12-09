import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RequestIdentity } from './identity.ts'
import { CreativeError, type CreativeLifecycle, type CreativeStart } from './creative-lifecycle.ts'
import { authorizeReviewSession, reviewJSON, validReviewSession, type DiffReviewConfig } from './diff-review-routes.ts'

export async function handleCreativeLifecycleRoute(req: IncomingMessage, res: ServerResponse, identity: RequestIdentity,
  config: DiffReviewConfig, service?: CreativeLifecycle): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://lumo.local'), match = /^\/lumo\/api\/creative-history(?:\/([a-f0-9-]{36})(?:\/(reconcile|resume|content))?)?$/u.exec(url.pathname)
  if (!match) return false
  const write = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)) }
  if (!service) { write(503, { error: '创作记录持久化服务尚未就绪' }); return true }
  try {
    const id = match[1], action = match[2]
    if (!id && req.method === 'GET') {
      const records = await service.list(identity), visible = []
      for (const row of records) if (await authorizeReviewSession(identity, config, row.sessionId)) visible.push(row)
      write(200, { records: visible }); return true
    }
    if (!id && req.method === 'POST') {
      let input: Record<string, unknown>
      try { input = await reviewJSON(req, 32_768) } catch { throw new CreativeError('创作请求格式无效', 400) }
      if (Object.keys(input).some(key => !['id', 'title', 'sessionId', 'workspacePath', 'outputDirectory', 'sources'].includes(key))
        || typeof input.sessionId !== 'string' || !validReviewSession(input.sessionId)) throw new CreativeError('创作请求格式无效', 400)
      if (!await authorizeReviewSession(identity, config, input.sessionId)) throw new CreativeError('无权记录此创作会话', 403)
      write(201, { record: await service.start(identity, input as unknown as CreativeStart) }); return true
    }
    if (id) {
      const record = await service.get(identity, id)
      if (!await authorizeReviewSession(identity, config, record.sessionId)) throw new CreativeError('创作会话权限已变化', 403)
      if (req.method === 'POST' && action === 'reconcile') {
        let input: Record<string, unknown>
        try { input = await reviewJSON(req) } catch { throw new CreativeError('成果核对请求格式无效', 400) }
        if (Object.keys(input).length) throw new CreativeError('成果状态与文件只能由服务端核对', 400)
        write(200, { record: await service.reconcile(identity, id) }); return true
      }
      if (req.method === 'GET' && action === 'resume') { write(200, { sessionId: record.sessionId, workspacePath: record.workspacePath, creationId: record.id }); return true }
      if (req.method === 'GET' && !action) { write(200, { record }); return true }
      if (req.method === 'GET' && action === 'content') {
        const version = Number(url.searchParams.get('version')), index = Number(url.searchParams.get('file'))
        if (url.searchParams.getAll('version').length !== 1 || url.searchParams.getAll('file').length !== 1 || !Number.isSafeInteger(version) || version < 1 || !Number.isSafeInteger(index) || index < 0) throw new CreativeError('成果版本或文件参数无效', 400)
        const { body, file } = await service.content(identity, id, version, index)
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(body.length), 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.attachment.name)}`,
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" }); res.end(body); return true
      }
    }
    write(405, { error: '此创作操作不支持当前请求方法' })
  } catch (error) { write(error instanceof CreativeError ? error.status : 503, { error: error instanceof CreativeError ? error.message : '创作记录或文件暂不可用，请稍后重试' }) }
  return true
}
