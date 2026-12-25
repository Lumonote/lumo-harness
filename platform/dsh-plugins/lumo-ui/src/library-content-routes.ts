import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RequestIdentity } from './identity.ts'
import type { LibraryContentManager, LibraryContentVersion } from '../../../shared/seam-contracts/library-content.ts'
import { libraryContentReference } from '../../../shared/seam-contracts/library-content.ts'
import type { KnowledgeLibraryManagerService, ObjectStoreService } from './library-services.ts'
import { documentChunks, publicLibraryFile } from './library-document.ts'
import { EDITOR_LIMIT, editableDocumentText, validateEditableDocument } from './library-content-format.ts'
import { handleWorkbenchAsset } from './workbench-assets.ts'
import { handleDocumentEditorAsset } from './document-editor-assets.ts'
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
export const libraryEditorIdentity = (identity: RequestIdentity): string => hash(Buffer.from(JSON.stringify([identity.realm, identity.userId, identity.projectId ?? '', identity.deptId ?? '', [...identity.roles].sort()])))
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u
function publicVersion(v: LibraryContentVersion) { const { objectKey: _key, referenceId: _ref, ...rest } = v; return rest }
export async function handleLibraryContentRoutes(req: IncomingMessage, res: ServerResponse, deps: {
  identity: RequestIdentity; knowledge: unknown; objects: ObjectStoreService | undefined; isAdmin: boolean
  readBody(req: IncomingMessage, limit?: number): Promise<Buffer>
  writeJson(res: ServerResponse, status: number, value: unknown): void
}): Promise<boolean> {
  if (await handleWorkbenchAsset(req, res)) return true
  if (handleDocumentEditorAsset(req, res)) return true
  const url = new URL(req.url ?? '/', 'http://lumo.local')
  const editorIdentity = libraryEditorIdentity(deps.identity)
  if (url.pathname === '/lumo/api/knowledge/library/editor-identity') {
    res.setHeader('cache-control', 'no-store')
    deps.writeJson(res, req.method === 'GET' ? 200 : 405, req.method === 'GET' ? { editorIdentity } : { error: '请求方法不受支持' }); return true
  }
  const match = url.pathname.match(/^\/lumo\/api\/knowledge\/library\/files\/([A-Za-z0-9_-]{1,128})\/(editor|versions)(?:\/(\d+))?$/u)
  if (!match) return false
  const { writeJson, identity, objects } = deps
  res.setHeader('cache-control', 'no-store')
  const fail = (status: number, error: string) => writeJson(res, status, { error })
  const expectedIdentity = req.headers['x-lumo-editor-identity']
  if ((expectedIdentity !== undefined || req.method === 'PUT') && expectedIdentity !== editorIdentity) { fail(401, '文档编辑身份已变化，请关闭后重新打开'); return true }
  const manager = deps.knowledge as Partial<KnowledgeLibraryManagerService & LibraryContentManager> | undefined
  if (!manager?.saveLibraryContent || !manager.listLibraryVersions || !manager.getLibraryVersion || !manager.getLibraryFile || !manager.canAccessLibraryFile || !objects) { fail(501, '当前资料库未提供原子正文保存和版本管理'); return true }
  const docId = match[1]!, action = match[2], revision = match[3] ? Number(match[3]) : undefined
  if (url.searchParams.size || revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1) || action === 'editor' && revision !== undefined) { fail(400, '资料编辑请求无效'); return true }
  const actor = { realm: identity.realm, docId, actorUserId: identity.userId, roles: identity.roles, isAdmin: deps.isAdmin }
  try {
    if (!await manager.canAccessLibraryFile({ ...actor, userId: identity.userId, access: req.method === 'PUT' ? 'editor' : 'viewer' })) { fail(403, '没有访问此资料正文的权限'); return true }
    const file = await manager.getLibraryFile(docId, identity.realm)
    if (!file) { fail(404, '资料不存在'); return true }
    if (req.method === 'GET' && action === 'versions' && revision === undefined) {
      writeJson(res, 200, { editorIdentity, versions: (await manager.listLibraryVersions(actor)).map(publicVersion) }); return true
    }
    if (req.method === 'GET') {
      const version = action === 'versions' ? await manager.getLibraryVersion({ ...actor, revision: revision! }) : undefined
      if (action === 'versions' && !version) { fail(404, '资料版本不存在'); return true }
      const selected = version ?? file, content = await objects.get(identity.realm, selected.objectKey)
      if (!content || content.body.length !== selected.byteSize || hash(content.body) !== selected.sha256) { fail(409, '资料内容与版本摘要不一致，请重试或联系管理员'); return true }
      validateEditableDocument(selected.filename, content.body)
      // Recheck after reading an object; a revoked share cannot use the prior lookup.
      if (!await manager.canAccessLibraryFile({ ...actor, userId: identity.userId, access: 'viewer' })) { fail(403, '资料访问权限已变更'); return true }
      const canEdit = await manager.canAccessLibraryFile({ ...actor, userId: identity.userId, access: 'editor' })
      writeJson(res, 200, { editorIdentity, file: { ...publicLibraryFile(file), canEdit }, ...(version ? { version: publicVersion(version) } : {}), content: content.body.toString('base64') }); return true
    }
    if (req.method !== 'PUT' || action !== 'editor') { fail(405, '请求方法不受支持'); return true }
    const expectedRevision = Number(req.headers['x-lumo-expected-revision']), expectedSha256 = req.headers['x-lumo-expected-sha256'], requestId = req.headers['x-lumo-save-id']
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(expectedSha256) || typeof requestId !== 'string' || !uuid.test(requestId)) { fail(400, '保存需要原版本、内容摘要及有效请求标识'); return true }
    const validated = validateEditableDocument(file.filename, await deps.readBody(req, EDITOR_LIMIT)), bytes = Buffer.from(validated.bytes)
    const text = await editableDocumentText(validated.format, bytes)
    const reference = { realm: identity.realm, kind: 'knowledge-file' as const, referenceId: libraryContentReference(docId, requestId) }
    const objectKey = objects.managedContent ? (await objects.managedContent.put(reference, bytes, file.mimeType)).objectKey : await objects.putContent(identity.realm, bytes, file.mimeType)
    let saved
    try { saved = await manager.saveLibraryContent({ ...actor, requestId, expectedRevision, expectedSha256,
      filename: file.filename, mimeType: file.mimeType, objectKey, byteSize: bytes.length, sha256: hash(bytes),
      chunks: documentChunks(text, file.filename, file.mimeType), extractionState: 'ready' }) }
    catch (error) {
      const refusal=error as {code?:string;name?:string;status?:number}
      // Only definite rejection can end an upload reservation. An unknown DB
      // result retains its reservation and immutable request identity for retry.
      if (objects.managedContent && (refusal.code==='forbidden' || refusal.name==='KnowledgeSourceConflictError' || refusal.status===507 || error instanceof TypeError)) {
        try { await objects.managedContent.abandon(reference) } catch { /* Preserve the original failure; cleanup can be retried. */ }
      }
      throw error
    }
    writeJson(res, 200, { editorIdentity, file: publicLibraryFile(saved), ...(validated.format === 'html' ? { content: bytes.toString('base64') } : {}) })
  } catch (error) {
    const e = error as { name?: string; code?: string; status?: number }
    fail(e.code === 'forbidden' ? 403 : e.name === 'KnowledgeSourceConflictError' ? 409 : e.status ?? (error instanceof RangeError ? 413 : error instanceof TypeError ? 400 : 500), error instanceof Error ? error.message : '资料正文请求失败')
  }
  return true
}
