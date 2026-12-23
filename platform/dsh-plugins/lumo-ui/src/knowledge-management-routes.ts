import { safeID, requiredText, libraryRevision, libraryDestination, expectedSourceVersion, libraryGrants, libraryEntities, sourceWrite, knowledgeManagementStatus } from './knowledge-inputs.ts'
import type { KnowledgeLibraryManagerService, ObjectStoreService, ManagedContentReference } from './library-services.ts'
import { handleLibraryContentRoutes } from './library-content-routes.ts'
import { handleKnowledgeCreativeRoutes } from './knowledge-creative-routes.ts'
import { createHash, randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import type { ServerResponse } from 'node:http'
import { LIBRARY_UPLOAD_LIMIT, safeUploadFilename, libraryMimeType, extractLibraryText, documentChunks, publicLibraryFile, type LibraryFileInfo } from './library-document.ts'
import type { RequestIdentity } from './identity.ts'
import { writeJson, readBody, readJson, isRealmAdmin, type ApiRequest } from './http-runtime.ts'

/** Read-only browser projection of the platform KnowledgeSeam. */
export interface KnowledgeQueryService {
  query(request: { realm: string; roles: string[]; userId?: string; libraryAdmin?: boolean; text: string; topK: number; scope: 'published' | 'draft'; spaces?: readonly string[] }): Promise<Array<{ docId: string; sourceVersion: number; score: number; text: string }>>
}

export interface OfficeToPdfService {
  convert(request: {
    extension: 'docx' | 'pptx'
    priority: 'foreground'
    source: {
      key: string
      version: string
      bytes: number
      read(signal: AbortSignal, maxBytes: number): Promise<{ bytes: Uint8Array; version: string }>
    }
  }, signal?: AbortSignal): Promise<{ pdf: Uint8Array; missingFonts: string[] }>
}

/** 管理面需要的最小来源能力。它保持为运行时检测的可选扩展：Milvus
 * 只保存向量投影，不能被 UI 误当成源内容的权威存储。 */
interface KnowledgeSourceManagerService {
  listSources(realm: string): Promise<Array<{
    docId: string; realm: string; space: string; title: string; sourceVersion: number
    embeddingModel: string; chunkCount: number; updatedAt: string
  }>>
  getSource(docId: string, realm: string): Promise<{
    doc: { docId: string; realm: string; space: string; title: string; sourceVersion: number; embeddingModel: string }
    chunks: Array<{ text: string; metadata: Record<string, unknown> }>
  } | undefined>
  upsertSource(entry: {
    docId: string; realm: string; space: string; title: string
    chunks: Array<{ text: string; metadata: Record<string, unknown> }>
    expectedSourceVersion?: number
  }): Promise<{
    docId: string; realm: string; space: string; title: string; sourceVersion: number
    embeddingModel: string; chunkCount: number; updatedAt: string
  }>
  removeSource(docId: string, realm: string, expectedSourceVersion: number): Promise<void>
  rebuild(realm: string): Promise<void>
}

function sourceManager(knowledge: KnowledgeQueryService | undefined): KnowledgeSourceManagerService | undefined {
  if (knowledge === undefined || typeof knowledge !== 'object') return undefined
  const candidate = knowledge as Partial<KnowledgeSourceManagerService>
  return typeof candidate.listSources === 'function'
    && typeof candidate.getSource === 'function'
    && typeof candidate.upsertSource === 'function'
    && typeof candidate.removeSource === 'function'
    && typeof candidate.rebuild === 'function'
    ? candidate as KnowledgeSourceManagerService
    : undefined
}

function knowledgeLibrary(knowledge: KnowledgeQueryService | undefined): KnowledgeLibraryManagerService | undefined {
  if (knowledge === undefined || typeof knowledge !== 'object') return undefined
  const candidate = knowledge as Partial<KnowledgeLibraryManagerService>
  const methods: Array<keyof KnowledgeLibraryManagerService> = [
    'listLibraryFolders', 'canAccessLibraryFolder', 'createLibraryFolder', 'deleteLibraryFolder',
    'listLibraryFiles', 'getLibraryFile', 'createLibraryFile', 'removeLibraryFile', 'canAccessLibraryFile',
    'setLibraryGrants', 'listLibraryGrants', 'getSource', 'upsertSource',
  ]
  return methods.every(method => typeof candidate[method] === 'function')
    ? candidate as KnowledgeLibraryManagerService : undefined
}

function requireKnowledgeLibrary(res: ServerResponse, knowledge: KnowledgeQueryService | undefined): KnowledgeLibraryManagerService | undefined {
  const manager = knowledgeLibrary(knowledge)
  if (manager === undefined) {
    writeJson(res, 501, { error: '当前资料库 Provider 不支持文件目录管理；请使用 PostgreSQL 权威资料库。' })
    return undefined
  }
  return manager
}

function requireKnowledgeAdmin(res: ServerResponse, identity: RequestIdentity, knowledge: KnowledgeQueryService | undefined, singleMachine = false): KnowledgeSourceManagerService | undefined {
  // 单机版（Local Desktop）是单用户、无租户的 fallback 身份（realm 固定、无断言签名），
  // 角色门不适用：vault provider 本身只读（upsertSource 显式拒绝，编辑归 Obsidian 插件）。
  if (!singleMachine && !isRealmAdmin(identity)) {
    writeJson(res, 403, { error: 'knowledge source management requires realm_admin, platform_admin, or admin' })
    return undefined
  }
  const manager = sourceManager(knowledge)
  if (manager === undefined) {
    writeJson(res, 501, { error: 'knowledge source management is unavailable for the configured vector provider' })
    return undefined
  }
  return manager
}

export async function handleKnowledgeManagementRoutes(
  { config, identity, req, res, pathname }: ApiRequest,
  knowledge: KnowledgeQueryService | undefined, objectStore: ObjectStoreService | undefined, officeToPdf: OfficeToPdfService | undefined,
): Promise<boolean> {
  // 单机版（Local Desktop）：vault 知识源 + fallback 身份,知识管理路由不套 realm 管理员角色门。
  const singleMachine = config.deploymentMode === 'local'
  if (req.method === 'POST' && pathname === '/lumo/api/knowledge/query') {
    if (knowledge === undefined) {
      writeJson(res, 501, { error: '本地单机不提供语义知识库；请连接服务器单例或服务器集群。' })
      return true
    }
    try {
      const body = await readJson(req)
      const text = typeof body['text'] === 'string' ? body['text'].trim() : ''
      if (text.length === 0 || text.length > 2_000) { writeJson(res, 400, { error: '检索问题长度应为 1–2000 字符' }); return true }
      const spaces = body['spaces']
      // Space names are selectors, never identity or authorization. Vault folder
      // names may be Unicode; validate bounds without narrowing them to ASCII IDs.
      if (spaces !== undefined && (!Array.isArray(spaces) || spaces.length > 64
        || spaces.some(space => typeof space !== 'string' || !space || space.length > 128 || space.trim() !== space || /[\x00-\x1f\x7f]/u.test(space)))) {
        writeJson(res, 400, { error: 'spaces 应为最多 64 个有效空间名称；每项 1–128 字符且不含控制字符或首尾空白' }); return true
      }
      const requestedTopK = typeof body['topK'] === 'number' && Number.isInteger(body['topK']) ? body['topK'] : 8
      const hits = await knowledge.query({ realm: identity.realm, roles: identity.roles, userId: identity.userId, libraryAdmin: isRealmAdmin(identity), text, topK: Math.min(Math.max(requestedTopK, 1), 20), scope: 'published', ...(spaces === undefined ? {} : { spaces: [...new Set(spaces as string[])] }) })
      writeJson(res, 200, { query: text, scope: 'published', hits })
    } catch (error) {
      const status = knowledgeManagementStatus(error)
      writeJson(res, status, { error: error instanceof Error ? error.message : 'knowledge query failed' })
    }
    return true
  }

  const libraryFoldersPath = '/lumo/api/knowledge/library/folders'
  if (req.method === 'GET' && libraryFoldersPath === pathname) {
    const manager = requireKnowledgeLibrary(res, knowledge)
    if (manager === undefined) return true
    try { writeJson(res, 200, { folders: await manager.listLibraryFolders(identity.realm, identity.userId, identity.roles, isRealmAdmin(identity)) }) }
    catch (error) { writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : '资料文件夹不可用' }) }
    return true
  }
  if (req.method === 'POST' && libraryFoldersPath === pathname) {
    const manager = requireKnowledgeLibrary(res, knowledge)
    if (manager === undefined) return true
    try {
      const body = await readJson(req)
      const parentId = body['parentId'] === null || body['parentId'] === undefined ? null : safeID(typeof body['parentId'] === 'string' ? body['parentId'] : undefined)
      if (parentId === undefined) throw new TypeError('parentId 无效')
      if (parentId !== null && !isRealmAdmin(identity) && !await manager.canAccessLibraryFolder({ realm: identity.realm, folderId: parentId, userId: identity.userId, roles: identity.roles, isAdmin: false, access: 'editor' })) {
        writeJson(res, 403, { error: '没有在此资料文件夹中创建子目录的权限' }); return true
      }
      const folder = await manager.createLibraryFolder({
        realm: identity.realm, parentId, name: requiredText(body, 'name', 240), ownerUserId: identity.userId,
        roles: identity.roles, isAdmin: isRealmAdmin(identity),
      })
      writeJson(res, 201, { folder })
    } catch (error) { writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : '资料文件夹未创建' }) }
    return true
  }

  const libraryFolder = pathname.match(/^\/lumo\/api\/knowledge\/library\/folders\/([^/]+)(?:\/(shares))?$/u)
  if (libraryFolder !== null) {
    const folderId = safeID(libraryFolder[1])
    if (folderId === undefined) { writeJson(res, 400, { error: '资料文件夹 ID 无效' }); return true }
    const manager = requireKnowledgeLibrary(res, knowledge)
    if (manager === undefined) return true
    const isAdmin = isRealmAdmin(identity)
    if (libraryFolder[2] === 'shares') {
      if (!await manager.canAccessLibraryFolder({ realm: identity.realm, folderId, userId: identity.userId, roles: identity.roles, isAdmin, access: 'editor' })) {
        writeJson(res, 403, { error: '没有管理此资料文件夹分享的权限' }); return true
      }
      if (req.method === 'GET') {
        try { writeJson(res, 200, { grants: await manager.listLibraryGrants(identity.realm, 'folder', folderId) }) }
        catch (error) { writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : '分享权限读取失败' }) }
        return true
      }
      if (req.method === 'PUT') {
        try { await manager.setLibraryGrants({ realm: identity.realm, resourceType: 'folder', resourceId: folderId, actorUserId: identity.userId, roles: identity.roles, isAdmin, grants: libraryGrants(await readJson(req)) }); writeJson(res, 200, { folderId, state: 'shared' }) }
        catch (error) { writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : '分享权限未保存' }) }
        return true
      }
      writeJson(res, 405, { error: 'method not allowed' }); return true
    }
    if (req.method === 'PATCH') {
      if (typeof manager.updateLibraryFolder !== 'function') { writeJson(res, 501, { error: '当前资料库不支持整理目录，请更新 Provider' }); return true }
      try {
        const body = await readJson(req)
        const expectedRevision = libraryRevision(body, true)
        const name = Object.hasOwn(body, 'name') ? requiredText(body, 'name', 240) : undefined
        const parentId = libraryDestination(body, 'parentId')
        if (name === undefined && parentId === undefined) throw new TypeError('请提供目录名称或目标目录')
        const folder = await manager.updateLibraryFolder({ realm: identity.realm, folderId, actorUserId: identity.userId, roles: identity.roles, isAdmin, expectedRevision, ...(name === undefined ? {} : { name }), ...(parentId === undefined ? {} : { parentId }) })
        writeJson(res, 200, { folder })
      } catch (error) { writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : '资料目录未更新' }) }
      return true
    }
    if (req.method === 'DELETE') {
      try {
        const body = await readJson(req, 1 << 20, true)
        // Old providers do not expose revisions. Keep their empty DELETE body
        // readable, while a versioned provider must compare the displayed version.
        const folder = (await manager.listLibraryFolders(identity.realm, identity.userId, identity.roles, isAdmin)).find(item => item.folderId === folderId)
        const expectedRevision = libraryRevision(body, folder?.revision !== undefined)
        await manager.deleteLibraryFolder({ realm: identity.realm, folderId, actorUserId: identity.userId, roles: identity.roles, isAdmin, ...(expectedRevision === undefined ? {} : { expectedRevision }) })
        writeJson(res, 200, { folderId, state: 'removed' })
      }
      catch (error) { writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : '资料文件夹未删除' }) }
      return true
    }
    writeJson(res, 405, { error: 'method not allowed' }); return true
  }

  if (await handleKnowledgeCreativeRoutes(req, res, { identity, knowledge, isAdmin: isRealmAdmin(identity), local: singleMachine, readJson, writeJson })) return true
  if (await handleLibraryContentRoutes(req, res, { identity, knowledge, objects: objectStore, readBody, writeJson, isAdmin: isRealmAdmin(identity) })) return true
  const libraryFilesPath = '/lumo/api/knowledge/library/files'
  if (req.method === 'GET' && libraryFilesPath === pathname) {
    const manager = requireKnowledgeLibrary(res, knowledge)
    if (manager === undefined) return true
    try { writeJson(res, 200, { files: (await manager.listLibraryFiles(identity.realm, identity.userId, identity.roles, isRealmAdmin(identity))).map(publicLibraryFile) }) }
    catch (error) { writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : '资料文件读取失败' }) }
    return true
  }
  if (req.method === 'POST' && libraryFilesPath === pathname) {
    const manager = requireKnowledgeLibrary(res, knowledge)
    if (manager === undefined) return true
    if (objectStore === undefined) { writeJson(res, 501, { error: '对象存储未装配，无法上传资料文件' }); return true }
    if (objectStore.managedContent && manager.managedContentTransactions!==true) { writeJson(res,501,{error:'资料 Provider 尚不支持托管内容事务，请更新 Provider'});return true }
    const params = new URL(req.url ?? '/', 'http://lumo.local').searchParams
    const folderValue = params.get('folder_id')
    const folderId = folderValue === null ? null : safeID(folderValue)
    if (folderId === undefined) { writeJson(res, 400, { error: '资料文件夹 ID 无效' }); return true }
    if (folderId !== null && !await manager.canAccessLibraryFolder({ realm: identity.realm, folderId, userId: identity.userId, roles: identity.roles, isAdmin: isRealmAdmin(identity), access: 'editor' })) {
      writeJson(res, 403, { error: '没有在此资料文件夹中上传资料的权限' }); return true
    }
    let reservation: ManagedContentReference | undefined
    try {
      const filename = safeUploadFilename(typeof req.headers['x-lumo-file-name'] === 'string' ? req.headers['x-lumo-file-name'] : undefined)
      const mimeType = libraryMimeType(filename)
      if (mimeType === undefined) { writeJson(res, 415, { error: '支持 PDF、常见图片、TXT、Markdown、CSV、JSON、HTML、XML、YAML、DOCX、XLSX、PPTX 文件' }); return true }
      const body = await readBody(req, LIBRARY_UPLOAD_LIMIT)
      if (body.length === 0) { writeJson(res, 400, { error: '上传文件不能为空' }); return true }
      const entitiesHeader = req.headers['x-lumo-library-entities']
      if (entitiesHeader !== undefined && typeof entitiesHeader !== 'string') throw new TypeError('知识图谱实体标签格式无效')
      const entities = libraryEntities(typeof entitiesHeader === 'string' ? entitiesHeader : undefined)
      const extracted = await extractLibraryText(filename, mimeType.split(';', 1)[0]!, body)
      const chunks = extracted.text === '' ? [] : documentChunks(extracted.text, filename, mimeType, entities)
      const docId = `file-${randomUUID()}`
      reservation={realm:identity.realm,kind:'knowledge-file',referenceId:docId}
      const objectKey = objectStore.managedContent
        ? (await objectStore.managedContent.put(reservation,body,mimeType)).objectKey
        : await objectStore.putContent(identity.realm, body, mimeType)
      const file: LibraryFileInfo = {
        docId, realm: identity.realm, folderId, filename, mimeType, objectKey, byteSize: body.length,
        sha256: createHash('sha256').update(body).digest('hex'), ownerUserId: identity.userId,
        extractionState: extracted.extractionState, ocrState: extracted.ocrState, createdAt: new Date().toISOString(),
      }
      // Extraction and object storage can take seconds. Recheck destination ACL
      // inside the provider's write transaction after either operation completes.
      await manager.createLibraryFile(file, { roles: identity.roles, isAdmin: isRealmAdmin(identity) })
      try {
        if (chunks.length > 0) await manager.upsertSource({ docId, realm: identity.realm, space: 'library', title: filename, chunks })
      } catch (error) {
        await manager.removeLibraryFile(docId, identity.realm)
        throw error
      }
      const storedFile = await manager.getLibraryFile(docId, identity.realm)
      if (storedFile === undefined) { writeJson(res, 409, { error: '上传资料已被移除，请刷新列表' }); return true }
      writeJson(res, 201, { file: publicLibraryFile({ ...storedFile, canEdit: true }), indexed: extracted.text !== '' })
    } catch (error) {
      if(reservation && objectStore.managedContent) await objectStore.managedContent.abandon(reservation).catch(()=>{})
      writeJson(res, knowledgeManagementStatus(error), { error: knowledgeManagementStatus(error) === 507 ? '存储配额不足，请联系管理员调整容量' : error instanceof Error ? error.message : '资料文件未上传' })
    }
    return true
  }

  const libraryFile = pathname.match(/^\/lumo\/api\/knowledge\/library\/files\/([^/]+)(?:\/(preview|content|shares))?$/u)
  if (libraryFile !== null) {
    const docId = safeID(libraryFile[1])
    if (docId === undefined) { writeJson(res, 400, { error: '资料文件 ID 无效' }); return true }
    const manager = requireKnowledgeLibrary(res, knowledge)
    if (manager === undefined) return true
    const file = await manager.getLibraryFile(docId, identity.realm)
    if (file === undefined) { writeJson(res, 404, { error: '资料文件不存在' }); return true }
    const isAdmin = isRealmAdmin(identity)
    const route = libraryFile[2]
    if (route === undefined && req.method === 'PATCH') {
      if (typeof manager.updateLibraryFile !== 'function') { writeJson(res, 501, { error: '当前资料库不支持整理文件，请更新 Provider' }); return true }
      try {
        const body = await readJson(req)
        const expectedRevision = libraryRevision(body, true)
        const filename = Object.hasOwn(body, 'filename') ? requiredText(body, 'filename', 240) : undefined
        const folderId = libraryDestination(body, 'folderId')
        if (filename === undefined && folderId === undefined) throw new TypeError('请提供文件名称或目标目录')
        const updated = await manager.updateLibraryFile({ realm: identity.realm, docId, actorUserId: identity.userId, roles: identity.roles, isAdmin, expectedRevision, ...(filename === undefined ? {} : { filename }), ...(folderId === undefined ? {} : { folderId }) })
        writeJson(res, 200, { file: publicLibraryFile(updated) })
      } catch (error) { writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : '资料文件未更新' }) }
      return true
    }
    if (route === undefined && req.method === 'DELETE') {
      if (typeof manager.deleteLibraryFile !== 'function') { writeJson(res, 501, { error: '当前知识库不支持文件删除' }); return true }
      try {
        const body = await readJson(req)
        if (typeof body.expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(body.expectedSha256)) throw new TypeError('请刷新文件列表后提交当前文件版本')
        const expectedRevision = libraryRevision(body, file.revision !== undefined)
        await manager.deleteLibraryFile({ realm: identity.realm, docId, actorUserId: identity.userId, roles: identity.roles, isAdmin, expectedSha256: body.expectedSha256, ...(expectedRevision === undefined ? {} : { expectedRevision }) })
        writeJson(res, 200, { docId, state: 'removed' })
      } catch (error) { writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : '资料文件未删除' }) }
      return true
    }
    if (route === 'shares') {
      if (!await manager.canAccessLibraryFile({ docId, realm: identity.realm, userId: identity.userId, roles: identity.roles, isAdmin, access: 'editor' })) { writeJson(res, 403, { error: '没有管理此资料文件分享的权限' }); return true }
      if (req.method === 'GET') {
        try { writeJson(res, 200, { grants: await manager.listLibraryGrants(identity.realm, 'file', docId) }) }
        catch (error) { writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : '分享权限读取失败' }) }
        return true
      }
      if (req.method === 'PUT') {
        try { await manager.setLibraryGrants({ realm: identity.realm, resourceType: 'file', resourceId: docId, actorUserId: identity.userId, roles: identity.roles, isAdmin, grants: libraryGrants(await readJson(req)) }); writeJson(res, 200, { docId, state: 'shared' }) }
        catch (error) { writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : '分享权限未保存' }) }
        return true
      }
      writeJson(res, 405, { error: 'method not allowed' }); return true
    }
    if (req.method !== 'GET' || route === undefined) { writeJson(res, 405, { error: 'method not allowed' }); return true }
    if (!await manager.canAccessLibraryFile({ docId, realm: identity.realm, userId: identity.userId, roles: identity.roles, isAdmin, access: 'viewer' })) { writeJson(res, 403, { error: '没有查看此资料文件的权限' }); return true }
    if (objectStore === undefined) { writeJson(res, 501, { error: '对象存储未装配，无法读取资料文件' }); return true }
    try {
      const relativeKey=file.objectKey.startsWith(`${identity.realm}/`)?file.objectKey.slice(identity.realm.length+1):file.objectKey
      const stored = await objectStore.get(identity.realm, relativeKey)
      if (stored === undefined) { writeJson(res, 404, { error: '资料文件对象不存在' }); return true }
      const extension = extname(file.filename).toLowerCase()
      if (route === 'preview' && (extension === '.docx' || extension === '.pptx')) {
        if (officeToPdf === undefined) { writeJson(res, 503, { error: 'DSH Office 预览服务当前不可用' }); return true }
        if (stored.body.length !== file.byteSize || createHash('sha256').update(stored.body).digest('hex') !== file.sha256) {
          writeJson(res, 409, { error: '资料文件内容已变化，请刷新文件列表后重试' }); return true
        }
        const controller = new AbortController()
        const cancelIfDisconnected = (): void => { if (!res.writableEnded) controller.abort(new Error('Preview request disconnected')) }
        req.once('aborted', cancelIfDisconnected)
        res.once('close', cancelIfDisconnected)
        try {
          const rendered = await officeToPdf.convert({
            extension: extension.slice(1) as 'docx' | 'pptx', priority: 'foreground',
            source: {
              key: `knowledge-library:${identity.realm}:${docId}:${file.sha256}`,
              version: file.sha256, bytes: stored.body.length,
              read: async (signal, maxBytes) => {
                signal.throwIfAborted()
                if (stored.body.length > maxBytes) return { bytes: stored.body.subarray(0, maxBytes + 1), version: file.sha256 }
                return { bytes: stored.body, version: file.sha256 }
              },
            },
          }, controller.signal)
          if (controller.signal.aborted) return true
          res.writeHead(200, {
            'content-type': 'application/pdf',
            'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.filename.replace(/\.(docx|pptx)$/iu, '.pdf'))}`,
            'content-length': String(rendered.pdf.byteLength), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
          })
          res.end(rendered.pdf)
        } catch (error) {
          if (controller.signal.aborted) return true
          const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : 'failed'
          const message = code === 'input-too-large' ? 'Office 文件超过预览大小限制。'
            : code === 'unavailable' ? 'DSH Office 预览服务当前不可用。'
              : code === 'busy' ? 'Office 预览任务较多，请稍后重试。'
                : 'Office 文件无法转换为预览，请检查文件内容。'
          const status = code === 'input-too-large' ? 413 : code === 'unavailable' || code === 'busy' ? 503 : 422
          writeJson(res, status, { error: message })
        } finally {
          req.removeListener('aborted', cancelIfDisconnected)
          res.removeListener('close', cancelIfDisconnected)
        }
        return true
      }
      const isDownload = route === 'content' && new URL(req.url ?? '/', 'http://lumo.local').searchParams.get('download') === '1'
      const safeInline = route === 'preview' && (file.mimeType === 'application/pdf' || file.mimeType.startsWith('image/') || extension === '.xlsx')
      res.writeHead(200, {
        'content-type': isDownload ? 'application/octet-stream' : safeInline ? file.mimeType : 'text/plain; charset=utf-8',
        'content-disposition': `${isDownload ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
        'content-length': String(stored.body.length), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
      })
      res.end(stored.body)
    } catch (error) { writeJson(res, 502, { error: error instanceof Error ? error.message : '资料文件读取失败' }) }
    return true
  }

  // 来源内容是源真相，读取和写入都只给 realm 管理员。不能把 query 的
  // `allowedRoles` 当成来源编辑授权：检索角色与资料治理角色是不同边界。
  if (req.method === 'GET' && pathname === '/lumo/api/knowledge/sources') {
    const manager = requireKnowledgeAdmin(res, identity, knowledge, singleMachine)
    if (manager === undefined) return true
    try {
      const sources = await manager.listSources(identity.realm)
      writeJson(res, 200, { realm: identity.realm, state: 'synchronized', sources })
    } catch (error) {
      writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : 'knowledge sources unavailable' })
    }
    return true
  }

  if (req.method === 'POST' && pathname === '/lumo/api/knowledge/rebuild') {
    const manager = requireKnowledgeAdmin(res, identity, knowledge, singleMachine)
    if (manager === undefined) return true
    try {
      await manager.rebuild(identity.realm)
      writeJson(res, 200, { realm: identity.realm, state: 'synchronized' })
    } catch (error) {
      writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : 'knowledge rebuild failed' })
    }
    return true
  }

  if (req.method === 'POST' && pathname === '/lumo/api/knowledge/sources') {
    const manager = requireKnowledgeAdmin(res, identity, knowledge, singleMachine)
    if (manager === undefined) return true
    try {
      const summary = await manager.upsertSource(sourceWrite(await readJson(req), identity.realm))
      writeJson(res, 201, { source: summary, state: 'synchronized' })
    } catch (error) {
      writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : 'knowledge source was not saved' })
    }
    return true
  }

  const knowledgeSource = pathname.match(/^\/lumo\/api\/knowledge\/sources\/([^/]+)$/u)
  if (knowledgeSource !== null) {
    const docID = safeID(knowledgeSource[1])
    if (docID === undefined) { writeJson(res, 400, { error: 'invalid knowledge source id' }); return true }
    let manager: KnowledgeSourceManagerService | undefined
    if (req.method === 'GET' && !singleMachine && !isRealmAdmin(identity)) {
      const library = knowledgeLibrary(knowledge)
      if (library === undefined) { writeJson(res, 403, { error: 'knowledge source management requires realm_admin, platform_admin, or admin' }); return true }
      try {
        const file = await library.getLibraryFile(docID, identity.realm)
        if (file === undefined || !await library.canAccessLibraryFile({ docId: docID, realm: identity.realm, userId: identity.userId, roles: identity.roles, isAdmin: false })) {
          writeJson(res, 404, { error: 'knowledge source not found' }); return true
        }
        manager = sourceManager(knowledge)
        if (manager === undefined) { writeJson(res, 501, { error: 'knowledge source content is unavailable' }); return true }
      } catch (error) { writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : 'knowledge source unavailable' }); return true }
    } else {
      manager = requireKnowledgeAdmin(res, identity, knowledge, singleMachine)
      if (manager === undefined) return true
    }
    if (req.method === 'GET') {
      try {
        const source = await manager.getSource(docID, identity.realm)
        if (source === undefined) { writeJson(res, 404, { error: 'knowledge source not found' }); return true }
        writeJson(res, 200, { source, state: 'synchronized' })
      } catch (error) {
        writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : 'knowledge source unavailable' })
      }
      return true
    }
    if (req.method === 'PUT') {
      try {
        const summary = await manager.upsertSource(sourceWrite(await readJson(req), identity.realm, docID, true))
        writeJson(res, 200, { source: summary, state: 'synchronized' })
      } catch (error) {
        writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : 'knowledge source was not saved' })
      }
      return true
    }
    if (req.method === 'DELETE') {
      try {
        const body = await readJson(req)
        await manager.removeSource(docID, identity.realm, expectedSourceVersion(body['expectedSourceVersion'], true)!)
        writeJson(res, 200, { docId: docID, state: 'removed' })
      } catch (error) {
        writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : 'knowledge source was not removed' })
      }
      return true
    }
  }
  return false
}
