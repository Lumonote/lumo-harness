import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RequestIdentity } from './identity.ts'
import { libraryEditorIdentity } from './library-content-routes.ts'
import type { KnowledgeLibraryManagerService } from './library-services.ts'

interface Source { doc: { docId: string; realm: string; space: string; title: string; sourceVersion: number }; chunks: Array<{ text: string }> }
interface Knowledge {
  getSource?(docId: string, realm: string): Promise<Source | undefined>
  query(input: { realm: string; roles: string[]; userId: string; libraryAdmin: boolean; text: string; topK: number; scope: 'published'; spaces?: string[] }): Promise<Array<{ docId: string; sourceVersion: number; text: string }>>
}
export async function handleKnowledgeCreativeRoutes(req: IncomingMessage, res: ServerResponse, deps: {
  identity: RequestIdentity; knowledge: Knowledge | undefined; isAdmin: boolean; local: boolean
  readJson(req: IncomingMessage): Promise<Record<string, unknown>>
  writeJson(res: ServerResponse, status: number, body: unknown): void
}): Promise<boolean> {
  if (new URL(req.url ?? '/', 'http://lumo.local').pathname !== '/lumo/api/knowledge/creative-context') return false
  const { identity, knowledge, writeJson } = deps
  res.setHeader('cache-control', 'no-store')
  const fail = (status: number, error: string) => writeJson(res, status, { error })
  if (req.method !== 'POST') { fail(405, '请求方法不受支持'); return true }
  try {
    const body = await deps.readJson(req), fingerprint = libraryEditorIdentity(identity)
    if (body.editorIdentity !== undefined && body.editorIdentity !== fingerprint) { fail(401, '身份已变化，请重新选择创作资料'); return true }
    if (!Array.isArray(body.sources) || body.sources.length < 1 || body.sources.length > 20) { fail(400, '每次创作请选择 1–20 份资料'); return true }
    if (!knowledge) { fail(501, '当前运行时没有资料读取能力'); return true }
    const sources = [], seen = new Set<string>()
    const library = knowledge as Knowledge & Partial<KnowledgeLibraryManagerService>
    let length = 0
    for (const raw of body.sources) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('资料引用无效')
      const ref = raw as Record<string, unknown>
      if (typeof ref.docId !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/u.test(ref.docId) || !Number.isSafeInteger(ref.sourceVersion) || Number(ref.sourceVersion) < 1) throw new TypeError('资料来源和版本无效')
      const id = ref.docId, version = Number(ref.sourceVersion)
      const key = JSON.stringify([id, version, ref.query ? ref.text : ''])
      if (seen.has(key)) continue
      seen.add(key)
      let title = id, space = '', text = '', excerpt = false
      if (ref.query !== undefined) {
        if (typeof ref.query !== 'string' || !ref.query.trim() || ref.query.length > 2000 || typeof ref.text !== 'string' || !ref.text || ref.text.length > 200000) throw new TypeError('检索片段引用无效')
        const spaces = ref.spaces
        if (spaces !== undefined && (!Array.isArray(spaces) || spaces.length > 64 || spaces.some(space => typeof space !== 'string' || !space.trim() || space !== space.trim() || space.length > 128 || [...space].some(char => char.charCodeAt(0) < 32)))) throw new TypeError('检索空间无效')
        const hits = await knowledge.query({ realm: identity.realm, roles: identity.roles, userId: identity.userId, libraryAdmin: deps.isAdmin, text: ref.query, topK: 20, scope: 'published', ...(Array.isArray(spaces) ? { spaces: spaces as string[] } : {}) })
        const hit = hits.find(item => item.docId === id && item.sourceVersion === version && item.text === ref.text)
        if (!hit) { fail(409, '检索片段已变化或不再可见，请重新检索并选择'); return true }
        text = hit.text; excerpt = true
      } else {
        const canRead = async () => deps.local || deps.isAdmin || !!(library.getLibraryFile && library.canAccessLibraryFile && await library.getLibraryFile(id, identity.realm) && await library.canAccessLibraryFile({ docId: id, realm: identity.realm, userId: identity.userId, roles: identity.roles, isAdmin: false }))
        if (!await canRead()) { fail(403, '没有读取所选资料的权限'); return true }
        if (!knowledge.getSource) { fail(501, '当前资料源不支持全文读取'); return true }
        const source = await knowledge.getSource(id, identity.realm)
        if (!source || source.doc.docId !== id || source.doc.realm !== identity.realm || source.doc.sourceVersion !== version) { fail(409, '资料版本已变化，请重新选择最新版本'); return true }
        if (!await canRead()) { fail(403, '资料访问权限已变化'); return true }
        title = source.doc.title; space = source.doc.space; text = source.chunks.map(chunk => chunk.text).join('\n\n')
      }
      length += text.length
      if (length > 200000) { fail(413, '所选资料过长，请减少资料或选择相关检索片段'); return true }
      if (!text.trim()) { fail(409, '所选资料尚无可用文本，请完成提取后再试'); return true }
      sources.push({ docId: id, sourceVersion: version, realm: identity.realm, title, space, text, excerpt, sha256: createHash('sha256').update(text).digest('hex'), ...(excerpt ? { query: ref.query, ...(ref.spaces ? { spaces: ref.spaces } : {}) } : {}) })
    }
    writeJson(res, 200, { editorIdentity: fingerprint, sources })
  } catch (error) { fail(error instanceof TypeError ? 400 : 502, error instanceof Error ? error.message : '创作资料读取失败') }
  return true
}
