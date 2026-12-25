import { safeID } from './knowledge-inputs.ts'
import type { ObjectStoreService, ManagedContentReference } from './library-services.ts'
import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { LIBRARY_UPLOAD_LIMIT, safeUploadFilename } from './library-document.ts'
import type { RequestIdentity } from './identity.ts'
import { publishReviewedRepository, reconcileReviewedRepository, type RepositoryPublicationPermit } from './repository-publication.ts'
import type { Config } from './index.ts'
import { upstream, writeJson, readBody, readJson, safeRunID, requireClusterReady, writeUpstream, type ApiRequest } from './http-runtime.ts'

/** Read-only structural projection of the session-query seam. Keeping the
 * host plugin's build boundary local avoids pulling the platform contract
 * implementation (and its transitive runtime modules) into this UI package. */
export interface SessionLogQuerySeam {
  queryWithStaleness(sessionRef: string, options?: { readonly liveHead?: number; readonly maxLag?: number }): Promise<
    | { readonly kind: 'fresh'; readonly records: readonly unknown[] }
    | { readonly kind: 'stale'; readonly reason: string; readonly replicaHead: number; readonly liveHead: number; readonly lag: number }
  >
}

const TASK_ARTIFACT_GIT_LIMIT = 512 * 1024
const GIT_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/u
const GIT_REPOSITORY = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){1,8}$/u

async function invokeGitConnector(
  config: Config, identity: RequestIdentity, req: IncomingMessage, connectorID: 'github' | 'gitlab',
  operation: string, pathParams: Record<string, string>, query?: Record<string, string>, body?: Record<string, unknown>,
): Promise<unknown> {
  const payload = Buffer.from(JSON.stringify({ operation, pathParams, ...(query ? { query } : {}), ...(body ? { body } : {}), correlationId: `task-artifact-${Date.now()}` }), 'utf8')
  const result = await upstream(config, identity, 'connector', `/connectors/${connectorID}/invoke`, req, 'POST', payload, 'application/json')
  if (!result.ok) {
    const detail = typeof result.data === 'object' && result.data !== null && typeof (result.data as { error?: unknown }).error === 'string'
      ? (result.data as { error: string }).error : result.error ?? 'connector gateway rejected the request'
    throw new Error(`${connectorID} 连接器调用失败 (${result.status || 502})：${detail}`)
  }
  const response = result.data as { status?: unknown; body?: unknown } | null
  if (response === null || typeof response.status !== 'number' || response.status < 200 || response.status >= 300) {
    const code = typeof response?.status === 'number' ? response.status : 502
    const detail = typeof response?.body === 'string' ? response.body : JSON.stringify(response?.body ?? {})
    throw new Error(`${connectorID} API 返回 ${code}：${detail.slice(0, 600)}`)
  }
  return response.body
}

function gitObjectString(value: unknown, path: string): string {
  let current: unknown = value
  for (const key of path.split('.')) current = typeof current === 'object' && current !== null ? (current as Record<string, unknown>)[key] : undefined
  if (typeof current !== 'string' || current === '') throw new Error(`Git 服务没有返回 ${path}`)
  return current
}

// 控制面认的角色是**闭集**，写在 `platform/deploy/policies/session-control.rego` 的
// `commands` 表里：platform_admin / realm_admin / admin / approver / operator。
//
// 按权限从高到低取第一个被认出的角色，而不是 `identity.roles[0]`：只主张一个角色，
// 取到的若是治理侧的 `owner`，控制面会回「角色未被授予该指令」，而这个人其实还持有
// `realm_admin`——一个本可放行的指令被角色**顺序**挡掉，症状是「同一个人有时能按有时不能」。
// admin 同时包含 operator 与 approver 的全部指令，所以它排在两者之前。
const CONTROL_ROLES = ['platform_admin', 'realm_admin', 'admin', 'approver', 'operator'] as const
function controlRole(identity: RequestIdentity): string | undefined {
  return CONTROL_ROLES.find(role => identity.roles.includes(role))
}

function upstreamErrorMessage(body: unknown, fallback: string): string {
  if (typeof body === 'object' && body !== null) {
    const value = (body as { message?: unknown; error?: unknown }).message ?? (body as { error?: unknown }).error
    if (typeof value === 'string' && value !== '') return value
  }
  return fallback
}

function reportSessionRefs(body: Record<string, unknown>): string[] {
  const refs = new Set<string>()
  if (!Array.isArray(body['sections'])) return []
  for (const section of body['sections']) {
    if (typeof section !== 'object' || section === null || !Array.isArray((section as Record<string, unknown>)['evidence'])) continue
    for (const evidence of (section as Record<string, unknown>)['evidence'] as unknown[]) {
      if (typeof evidence !== 'object' || evidence === null) continue
      const ref = (evidence as Record<string, unknown>)['session_ref']
      if (typeof ref === 'string' && ref.trim() !== '') refs.add(ref.trim())
    }
  }
  return [...refs]
}

async function ensureFreshReportEvidence(query: SessionLogQuerySeam | undefined, body: Record<string, unknown>, req: IncomingMessage): Promise<{ ok: true } | { ok: false; status: number; body: Record<string, unknown> }> {
  const refs = reportSessionRefs(body)
  if (refs.length === 0) return { ok: true }
  if (query === undefined) return { ok: false, status: 503, body: { stale: true, reason: 'replication-lag', message: 'sessionLogQuery 未装配，拒绝写入无新鲜度证明的报告' } }
  const url = new URL(req.url ?? '/', 'http://lumo.local')
  const rawLiveHead = url.searchParams.get('live_head')
  const liveHead = rawLiveHead === null ? undefined : Number(rawLiveHead)
  if (liveHead !== undefined && (!Number.isSafeInteger(liveHead) || liveHead < 0)) return { ok: false, status: 400, body: { error: 'live_head must be a non-negative integer' } }
  for (const sessionRef of refs) {
    try {
      const envelope = await query.queryWithStaleness(sessionRef, { ...(liveHead === undefined ? {} : { liveHead }), maxLag: 8 })
      if (envelope.kind === 'stale') return { ok: false, status: 503, body: { stale: true, reason: envelope.reason, replica_head: envelope.replicaHead, live_head: envelope.liveHead, lag: envelope.lag, message: 'session log replication is stale; report was not persisted' } }
    } catch (error) {
      return { ok: false, status: 503, body: { stale: true, reason: 'replication-lag', message: error instanceof Error ? error.message : 'session log query failed' } }
    }
  }
  return { ok: true }
}

export async function handleTaskRoutes(
  { config, identity, req, res, pathname }: ApiRequest,
  sessionLogQuery: SessionLogQuerySeam | undefined, objectStore: ObjectStoreService | undefined,
): Promise<boolean> {
  if (req.method === 'POST' && pathname === '/lumo/api/delegations/preview') {
    try { writeUpstream(res, await upstream(config, identity, 'governance', '/v1/delegations/preview', req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const delegationCancel = pathname.match(/^\/lumo\/api\/delegations\/([^/]+)\/cancel$/u)
  if (req.method === 'POST' && delegationCancel !== null) {
    const taskID = safeID(delegationCancel[1])
    if (taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    writeUpstream(res, await upstream(config, identity, 'governance', `/v1/delegations/${encodeURIComponent(taskID)}/cancel`, req, 'POST'))
    return true
  }

  const delegationRetry = pathname.match(/^\/lumo\/api\/delegations\/([^/]+)\/retry$/u)
  if (req.method === 'POST' && delegationRetry !== null) {
    const taskID = safeID(delegationRetry[1])
    if (taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    try { writeUpstream(res, await upstream(config, identity, 'governance', `/v1/delegations/${encodeURIComponent(taskID)}/retry`, req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const delegationReassign = pathname.match(/^\/lumo\/api\/delegations\/([^/]+)\/reassign$/u)
  if (req.method === 'POST' && delegationReassign !== null) {
    const taskID = safeID(delegationReassign[1])
    if (taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    try { writeUpstream(res, await upstream(config, identity, 'governance', `/v1/delegations/${encodeURIComponent(taskID)}/reassign`, req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  if (pathname === '/lumo/api/workforce/progress') {
    if (!requireClusterReady(config, res)) return true
    if (req.method !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return true }
    const params = new URLSearchParams()
    const incoming = new URL(req.url ?? '/', 'http://lumo.local').searchParams
    for (const key of ['scope', 'limit', 'cursor', 'q', 'risk', 'worker_kind', 'project_id']) for (const value of incoming.getAll(key)) params.append(key, value)
    writeUpstream(res, await upstream(config, identity, 'governance', `/v1/workforce/progress?${params}`, req)); return true
  }
  const taskProgress = pathname.match(/^\/lumo\/api\/tasks\/([^/]+)\/progress$/u)
  if (taskProgress !== null) {
    if (!requireClusterReady(config, res)) return true
    const taskID = safeID(taskProgress[1])
    if (taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    const path = `/v1/tasks/${encodeURIComponent(taskID)}/progress`
    if (req.method === 'GET') { writeUpstream(res, await upstream(config, identity, 'governance', path, req)); return true }
    if (req.method === 'PUT') {
      try { writeUpstream(res, await upstream(config, identity, 'governance', path, req, 'PUT', await readBody(req))) }
      catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
    writeJson(res, 405, { error: 'method not allowed' }); return true
  }
  const delegationDetail = pathname.match(/^\/lumo\/api\/delegations\/([^/]+)$/u)
  if (req.method === 'GET' && delegationDetail !== null) {
    if (!requireClusterReady(config, res)) return true
    const taskID = safeID(delegationDetail[1])
    if (taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    writeUpstream(res, await upstream(config, identity, 'governance', `/v1/delegations/${encodeURIComponent(taskID)}`, req)); return true
  }

  const taskRuns = pathname.match(/^\/lumo\/api\/tasks\/([^/]+)\/runs$/u)
  if (req.method === 'GET' && taskRuns !== null) {
    const taskID = safeID(taskRuns[1])
    if (taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    writeUpstream(res, await upstream(config, identity, 'governance', `/v1/tasks/${encodeURIComponent(taskID)}/runs`, req))
    return true
  }

  const taskRunReview = pathname.match(/^\/lumo\/api\/tasks\/([^/]+)\/runs\/([^/]+)\/review-tasks$/u)
  if (taskRunReview !== null) {
    if (req.method !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return true }
    const taskID = safeID(taskRunReview[1]); const runID = safeRunID(taskRunReview[2])
    if (taskID === undefined || runID === undefined) { writeJson(res, 400, { error: 'invalid task or run id' }); return true }
    const key = req.headers['idempotency-key']
    if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/u.test(key)) { writeJson(res, 400, { error: 'valid Idempotency-Key required' }); return true }
    try {
      const payload = await readJson(req, 16 << 10)
      if (Object.keys(payload).length !== 1 || typeof payload.reviewer_worker_id !== 'string' || !/^agent:[A-Za-z0-9._-]{1,128}$/u.test(payload.reviewer_worker_id)) {
        writeJson(res, 400, { error: 'only an Agent reviewer_worker_id is accepted' }); return true
      }
      writeUpstream(res, await upstream(config, identity, 'governance', `/v1/tasks/${encodeURIComponent(taskID)}/runs/${encodeURIComponent(runID)}/review-tasks`, req, 'POST', Buffer.from(JSON.stringify(payload)), 'application/json'))
    } catch (error) { writeJson(res, error instanceof RangeError ? 413 : 400, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const taskCollaborators = pathname.match(/^\/lumo\/api\/tasks\/([^/]+)\/collaborators$/u)
  if (taskCollaborators !== null && (req.method === 'GET' || req.method === 'PUT')) {
    const taskID = safeID(taskCollaborators[1])
    if (taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    if (req.method === 'GET') {
      writeUpstream(res, await upstream(config, identity, 'governance', `/v1/tasks/${encodeURIComponent(taskID)}/collaborators`, req)); return true
    }
    try { writeUpstream(res, await upstream(config, identity, 'governance', `/v1/tasks/${encodeURIComponent(taskID)}/collaborators`, req, 'PUT', await readBody(req))) }
    catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const repositoryPublication=pathname.match(/^\/lumo\/api\/tasks\/([^/]+)\/runs\/([^/]+)\/repository-publication(?:\/(reconcile))?$/u)
  if(repositoryPublication){
    if(req.method!=='POST'&&(req.method!=='GET'||repositoryPublication[3])){writeJson(res,405,{error:'method_not_allowed'});return true}
    if(!requireClusterReady(config,res))return true
    const task=safeID(repositoryPublication[1]),run=safeRunID(repositoryPublication[2]);if(!task||!run){writeJson(res,400,{error:'invalid_task_run'});return true}
    const target=`/v1/tasks/${encodeURIComponent(task)}/runs/${encodeURIComponent(run)}/repository-publication`
    if(req.method==='GET'){writeUpstream(res,await upstream(config,identity,'governance',target,req));return true}
    if(repositoryPublication[3]==='reconcile'){
      // Browser input cannot select a publication, repository, commit or result.
      const prepared=await upstream(config,identity,'governance',`${target}/reconcile`,req,'POST',Buffer.from('{}'),'application/json')
      if(!prepared.ok){writeUpstream(res,prepared);return true}
      try{
        const permit=prepared.data as RepositoryPublicationPermit&{reconciliation_revision:number}
        if(!Number.isSafeInteger(permit.reconciliation_revision)||permit.reconciliation_revision<0)throw Error('invalid reconciliation revision')
        const observed=await reconcileReviewedRepository(permit,(operation,path,body,query)=>invokeGitConnector(config,identity,req,'github',operation,path,query,body))
        const saved=await upstream(config,identity,'governance',`${target}/${encodeURIComponent(permit.id)}/reconcile`,req,'PUT',Buffer.from(JSON.stringify({manifest_digest:permit.manifest_digest,revision:permit.reconciliation_revision,...observed})),'application/json')
        // Recheck current account, role, task and review after provider reads.
        if(!saved.ok){writeUpstream(res,saved);return true}
        writeUpstream(res,saved)
      }catch{writeJson(res,502,{error:'仓库核对未完成，请稍后显式核对；已消费的发布许可仍保持锁定。'})}
      return true
    }
    const authority=await upstream(config,identity,'governance',target,req,'POST',Buffer.from('{}'),'application/json')
    if(!authority.ok){writeUpstream(res,authority);return true}
    try{
      const permit=authority.data as RepositoryPublicationPermit
      const claim=await upstream(config,identity,'governance',`${target}/${encodeURIComponent(permit.id)}/claim`,req,'POST',Buffer.from(JSON.stringify({manifest_digest:permit.manifest_digest})),'application/json')
      if(!claim.ok){writeUpstream(res,claim);return true}
      const published=await publishReviewedRepository(claim.data as RepositoryPublicationPermit,(operation,path,body)=>invokeGitConnector(config,identity,req,'github',operation,path,undefined,body))
      const completed=await upstream(config,identity,'governance',`${target}/${encodeURIComponent(permit.id)}/complete`,req,'PUT',Buffer.from(JSON.stringify({manifest_digest:published.manifest_digest,url:published.url})),'application/json')
      if(!completed.ok){writeJson(res,502,{error:'草稿已创建，治理确认待核对；请查看任务审计，避免重复发布',url:published.url});return true}
      writeJson(res,201,published)
    }catch{writeJson(res,409,{error:'受控仓库发布未完成：基础提交可能已变化或授权不可用。请核对任务审计和已创建的分支；不会自动重试或合并。'})}
    return true
  }
  const taskArtifacts = pathname.match(/^\/lumo\/api\/tasks\/([^/]+)\/runs\/([^/]+)\/artifacts(?:\/([^/]+)(?:\/(content|publish))?)?$/u)
  if (taskArtifacts !== null) {
    const taskID = safeID(taskArtifacts[1]); const runID = safeRunID(taskArtifacts[2])
    const artifactID = taskArtifacts[3] === undefined ? undefined : safeID(taskArtifacts[3])
    const action = taskArtifacts[4]
    if (taskID === undefined || runID === undefined || (taskArtifacts[3] !== undefined && artifactID === undefined)) { writeJson(res, 400, { error: 'invalid task, run or artifact id' }); return true }
    const collectionPath = `/v1/tasks/${encodeURIComponent(taskID)}/runs/${encodeURIComponent(runID)}/artifacts`
    if (artifactID === undefined && req.method === 'GET') {
      writeUpstream(res, await upstream(config, identity, 'governance', collectionPath, req)); return true
    }
    if (artifactID === undefined && req.method === 'POST') {
      if (objectStore?.managedContent === undefined) { writeJson(res, 503, { error: '托管对象存储未装配，无法保存任务产物' }); return true }
      let managedReservation: ManagedContentReference | undefined
      try {
        const filename = safeUploadFilename(typeof req.headers['x-lumo-file-name'] === 'string' ? req.headers['x-lumo-file-name'] : undefined)
        const rawType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].split(';', 1)[0]!.trim().toLowerCase() : ''
        const contentType = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(rawType) ? rawType : 'application/octet-stream'
        const body = await readBody(req, LIBRARY_UPLOAD_LIMIT)
        if (body.length === 0) { writeJson(res, 400, { error: '上传文件不能为空' }); return true }
        const reservation = await upstream(config, identity, 'governance', collectionPath, req, 'POST', Buffer.from(JSON.stringify({ name: filename, content_type: contentType })), 'application/json')
        if (!reservation.ok) { writeUpstream(res, reservation); return true }
        const reserved = reservation.data as { id?: unknown }
        if (typeof reserved?.id !== 'string') { writeJson(res, 502, { error: '治理服务未返回产物记录 ID' }); return true }
        managedReservation = {realm:identity.realm,kind:'task-artifact',referenceId:reserved.id}
        const storageKey = (await objectStore.managedContent.put(managedReservation, body, contentType)).objectKey
        const sha256 = createHash('sha256').update(body).digest('hex')
        const completion = await upstream(config, identity, 'governance', `${collectionPath}/${encodeURIComponent(reserved.id)}/complete`, req, 'PUT', Buffer.from(JSON.stringify({ storage_key: storageKey, sha256, size_bytes: body.length })), 'application/json')
        if(!completion.ok)await objectStore.managedContent.abandon(managedReservation).catch(()=>{})
        writeUpstream(res, completion)
      } catch (error) {
        if(managedReservation)await objectStore.managedContent.abandon(managedReservation).catch(()=>{})
        writeJson(res, error instanceof RangeError ? 413 : error instanceof TypeError ? 400 : 503, { error: error instanceof RangeError ? '任务产物超过上传大小限制' : error instanceof TypeError ? '任务产物文件名或类型无效' : '任务产物上传失败，请稍后重试' })
      }
      return true
    }
    if(artifactID!==undefined && action===undefined && req.method==='DELETE'){
      try{writeUpstream(res,await upstream(config,identity,'governance',`${collectionPath}/${encodeURIComponent(artifactID)}`,req,'DELETE',await readBody(req)))}catch{writeJson(res,400,{error:'撤回产物请求无效'})}
      return true
    }
    if (artifactID !== undefined && action === 'content' && req.method === 'GET') {
      if (objectStore === undefined) { writeJson(res, 503, { error: '对象存储未装配，无法读取任务产物' }); return true }
      const storedRef = await upstream(config, identity, 'governance', `${collectionPath}/${encodeURIComponent(artifactID)}/storage`, req)
      if (!storedRef.ok) { writeUpstream(res, storedRef); return true }
      const ref = storedRef.data as { storage_key?: unknown; sha256?: unknown; size_bytes?: unknown; name?: unknown; content_type?: unknown }
      if (typeof ref.storage_key !== 'string' || typeof ref.sha256 !== 'string' || typeof ref.size_bytes !== 'number') { writeJson(res, 502, { error: '治理服务返回了无效的产物引用' }); return true }
      const stored = await objectStore.get(identity.realm, ref.storage_key.startsWith(`${identity.realm}/`) ? ref.storage_key.slice(identity.realm.length+1) : ref.storage_key)
      if (stored === undefined) { writeJson(res, 404, { error: '任务产物对象不存在' }); return true }
      const digest = createHash('sha256').update(stored.body).digest('hex')
      if (stored.body.length !== ref.size_bytes || digest !== ref.sha256) { writeJson(res, 502, { error: '任务产物完整性校验失败' }); return true }
      const filename = safeUploadFilename(typeof ref.name === 'string' ? encodeURIComponent(ref.name) : undefined)
      const encodedFilename = encodeURIComponent(filename).replaceAll("'", '%27')
      const mimeType = typeof ref.content_type === 'string' && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(ref.content_type) ? ref.content_type : 'application/octet-stream'
      res.writeHead(200, { 'content-type': mimeType, 'content-length': String(stored.body.length), 'content-disposition': `attachment; filename*=UTF-8''${encodedFilename}`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" })
      res.end(stored.body)
      return true
    }
    if (artifactID !== undefined && action === 'publish' && req.method === 'POST') {
      if (!requireClusterReady(config, res)) return true
      if (objectStore === undefined) { writeJson(res, 503, { error: '对象存储未装配，无法发布任务产物' }); return true }
      try {
        const input = await readJson(req)
        const provider = input['provider']
        const repository = typeof input['repository'] === 'string' ? input['repository'].trim() : ''
        const targetBranch = typeof input['target_branch'] === 'string' ? input['target_branch'].trim() : ''
        const filePath = typeof input['file_path'] === 'string' ? input['file_path'].trim() : ''
        const title = typeof input['title'] === 'string' ? input['title'].trim() : ''
        const description = typeof input['body'] === 'string' ? input['body'].trim() : ''
        if ((provider !== 'github' && provider !== 'gitlab') || !GIT_REPOSITORY.test(repository) || !GIT_BRANCH.test(targetBranch) ||
          filePath.length === 0 || filePath.length > 512 || filePath.startsWith('/') || filePath.includes('\\') ||
          filePath.split('/').some(part => part === '' || part === '.' || part === '..') || /[\u0000-\u001f\u007f]/u.test(filePath) ||
          title.length === 0 || title.length > 256 || description.length > 4000) {
          writeJson(res, 400, { error: 'Git 发布参数无效；请检查平台、仓库、分支、文件路径、标题和说明长度' }); return true
        }
        if (provider === 'github' && repository.split('/').length !== 2) { writeJson(res, 400, { error: 'GitHub 仓库格式应为 owner/repository' }); return true }
        const storageResponse = await upstream(config, identity, 'governance', `${collectionPath}/${encodeURIComponent(artifactID)}/storage?access=contributor`, req)
        if (!storageResponse.ok) { writeUpstream(res, storageResponse); return true }
        const ref = storageResponse.data as { storage_key?: unknown; sha256?: unknown; size_bytes?: unknown; name?: unknown }
        if (typeof ref.storage_key !== 'string' || typeof ref.sha256 !== 'string' || typeof ref.size_bytes !== 'number') { writeJson(res, 502, { error: '治理服务返回了无效的产物引用' }); return true }
        if (ref.size_bytes > TASK_ARTIFACT_GIT_LIMIT) { writeJson(res, 413, { error: `通过连接器 API 发布的单个文件上限为 ${TASK_ARTIFACT_GIT_LIMIT / 1024} KiB；产物仍可下载使用` }); return true }
        const stored = await objectStore.get(identity.realm, ref.storage_key.startsWith(`${identity.realm}/`) ? ref.storage_key.slice(identity.realm.length+1) : ref.storage_key)
        if (stored === undefined) { writeJson(res, 404, { error: '任务产物对象不存在' }); return true }
        const digest = createHash('sha256').update(stored.body).digest('hex')
        if (stored.body.length !== ref.size_bytes || digest !== ref.sha256) { writeJson(res, 502, { error: '任务产物完整性校验失败' }); return true }
        const branch = `lumo/task-${taskID.slice(-12)}-${artifactID.slice(-12)}-${Date.now()}`
        const content = stored.body.toString('base64')
        let result: unknown
        if (provider === 'github') {
          const [owner, repo] = repository.split('/')
          const repoPath = { owner: owner!, repo: repo! }
          const baseRef = await invokeGitConnector(config, identity, req, 'github', 'get_ref', { ...repoPath, ref: `heads/${targetBranch}` })
          const sha = gitObjectString(baseRef, 'object.sha')
          await invokeGitConnector(config, identity, req, 'github', 'create_ref', repoPath, undefined, { ref: `refs/heads/${branch}`, sha })
          await invokeGitConnector(config, identity, req, 'github', 'put_file', { ...repoPath, path: filePath }, undefined, { message: title, content, branch })
          result = await invokeGitConnector(config, identity, req, 'github', 'create_pull_request', repoPath, undefined, { title, head: branch, base: targetBranch, body: description, draft: true })
        } else {
          const projectPath = { project: repository }
          const baseRef = await invokeGitConnector(config, identity, req, 'gitlab', 'get_branch', { ...projectPath, branch: targetBranch })
          const refName = gitObjectString(baseRef, 'name')
          await invokeGitConnector(config, identity, req, 'gitlab', 'create_branch', projectPath, { branch, ref: refName })
          await invokeGitConnector(config, identity, req, 'gitlab', 'put_file', { ...projectPath, file_path: filePath }, undefined, { branch, content, encoding: 'base64', commit_message: title })
          result = await invokeGitConnector(config, identity, req, 'gitlab', 'create_merge_request', projectPath, undefined, { source_branch: branch, target_branch: targetBranch, title: `Draft: ${title}`, description })
        }
        const url = typeof result === 'object' && result !== null
          ? ((result as { html_url?: unknown; web_url?: unknown }).html_url ?? (result as { web_url?: unknown }).web_url)
          : undefined
        const number = typeof result === 'object' && result !== null
          ? ((result as { number?: unknown; iid?: unknown }).number ?? (result as { iid?: unknown }).iid)
          : undefined
        writeJson(res, 201, { provider, branch, ...(typeof url === 'string' ? { url } : {}), ...(typeof number === 'number' ? { number } : {}) })
      } catch (error) {
        writeJson(res, error instanceof RangeError ? 413 : error instanceof SyntaxError || error instanceof TypeError ? 400 : 502, { error: error instanceof Error ? error.message : 'Git 草稿发布失败' })
      }
      return true
    }
  }

  const taskTransition = pathname.match(/^\/lumo\/api\/tasks\/([^/]+)\/transition$/u)
  if (req.method === 'POST' && taskTransition !== null) {
    const taskID = safeID(taskTransition[1])
    if (taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    const body = await readBody(req)
    let transport = config
    try {
      // Completion can require live CI revalidation. Keep the original body for Governance.
      const event = JSON.parse(body.toString('utf8'))?.event
      if (typeof event === 'string' && event.trim() === 'complete' && config.timeoutMs < 18_000) transport = { ...config, timeoutMs: 18_000 }
    } catch { writeJson(res, 400, { error: 'invalid transition body' }); return true }
    writeUpstream(res, await upstream(transport, identity, 'governance', `/v1/tasks/${encodeURIComponent(taskID)}/transition`, req, 'POST', body))
    return true
  }

  // The collaboration view and the full run result are separate governance
  // faces: the collaboration payload carries summaries without multiplying large
  // outputs, and the result face is where the output itself lives.
  const taskCollaboration = pathname.match(/^\/lumo\/api\/tasks\/([^/]+)\/collaboration$/u)
  if (req.method === 'GET' && taskCollaboration !== null) {
    const taskID = safeID(taskCollaboration[1])
    if (taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    writeUpstream(res, await upstream(config, identity, 'governance', `/v1/tasks/${encodeURIComponent(taskID)}/collaboration`, req))
    return true
  }

  const taskRunResult = pathname.match(/^\/lumo\/api\/tasks\/([^/]+)\/runs\/([^/]+)\/result$/u)
  if (req.method === 'GET' && taskRunResult !== null) {
    const taskID = safeID(taskRunResult[1])
    const runID = safeRunID(taskRunResult[2])
    if (taskID === undefined || runID === undefined) { writeJson(res, 400, { error: 'invalid task or run id' }); return true }
    writeUpstream(res, await upstream(config, identity, 'governance', `/v1/tasks/${encodeURIComponent(taskID)}/runs/${encodeURIComponent(runID)}/result`, req))
    return true
  }

  // ---- 会话控制面（§8.4.3 的 Session Console 后端） ----
  //
  // 三条路径：读面（状态 + 按钮可用性 + 队列现场）、时间线、写面（一条控制指令）。
  //
  // **realm / role / actor 由代理按已验证会话覆盖，浏览器不能自报。** 控制面只认共享令牌，
  // 它自己的注释写着身份是「调用方主张 + OPA 判定」——也就是说，谁转发请求体谁就在主张身份。
  // 代理这一层是整条链上唯一知道真实身份的地方（cluster-management.md：浏览器不提供可信身份），
  // 所以主张必须在这里落地，而不是把它当作客户端的输入转发过去。
  const sessionControlEvents = pathname.match(/^\/lumo\/api\/sessions\/([^/]+)\/control\/events$/u)
  if (req.method === 'GET' && sessionControlEvents !== null) {
    const sessionRef = safeID(sessionControlEvents[1])
    if (sessionRef === undefined) { writeJson(res, 400, { error: 'invalid session ref' }); return true }
    // 游标与 limit 原样透传：控制面自己校验并回 400（`after` 非负、`limit` 正整数并夹到 500）。
    // 在这里再抄一份校验等于同一个契约面的第二份实现——漂移后症状是「某条查询被静默改写」。
    const query = new URL(req.url ?? '/', 'http://lumo.local').search
    writeUpstream(res, await upstream(config, identity, 'session-control', `/v1/sessions/${encodeURIComponent(sessionRef)}/control/events${query}`, req))
    return true
  }

  const sessionControl = pathname.match(/^\/lumo\/api\/sessions\/([^/]+)\/control$/u)
  if (sessionControl !== null) {
    const sessionRef = safeID(sessionControl[1])
    if (sessionRef === undefined) { writeJson(res, 400, { error: 'invalid session ref' }); return true }
    if (req.method === 'GET') {
      writeUpstream(res, await upstream(config, identity, 'session-control', `/v1/sessions/${encodeURIComponent(sessionRef)}/control`, req))
      return true
    }
    if (req.method === 'POST') {
      const role = controlRole(identity)
      // 认不出角色时**不转发**：把治理侧的 `owner`/`editor` 原样发过去会得到
      // 「角色未被授予该指令」，读起来像「你权限不够」，而事实是「这个面不认识你的角色」。
      // 两种拒绝该找的人不同——前者找管理员授权，后者是部署没有把治理角色映射到控制角色。
      if (role === undefined) { writeJson(res, 403, { error: 'no_control_role', detail: '当前身份在控制面上没有可用角色（需要 platform_admin / realm_admin / admin / approver / operator 之一）' }); return true }
      let body: Record<string, unknown>
      try { body = await readJson(req) } catch (error) { writeJson(res, error instanceof RangeError ? 413 : 400, { error: error instanceof Error ? error.message : 'invalid request body' }); return true }
      const forwarded = { ...body, realm: identity.realm, role, actor: identity.userId }
      writeUpstream(res, await upstream(config, identity, 'session-control', `/v1/sessions/${encodeURIComponent(sessionRef)}/control`, req, 'POST', Buffer.from(JSON.stringify(forwarded), 'utf8')))
      return true
    }
    writeJson(res, 405, { error: 'method_not_allowed' })
    return true
  }

  const taskAudit = pathname.match(/^\/lumo\/api\/tasks\/([^/]+)\/audit$/u)
  if (req.method === 'GET' && taskAudit !== null) {
    const taskID = safeID(taskAudit[1])
    if (taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    writeUpstream(res, await upstream(config, identity, 'governance', `/v1/tasks/${encodeURIComponent(taskID)}/audit`, req))
    return true
  }

  const taskReport = pathname.match(/^\/lumo\/api\/tasks\/([^/]+)\/report$/u)
  if (taskReport !== null && (req.method === 'GET' || req.method === 'POST')) {
    const taskID = safeID(taskReport[1])
    if (taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    const query = new URL(req.url ?? '/', 'http://lumo.local').search
    if (!new URL(req.url ?? '/', 'http://lumo.local').searchParams.get('project_id')) { writeJson(res, 400, { error: 'project_id is required for report authorization' }); return true }
    if (req.method === 'GET') { writeUpstream(res, await upstream(config, identity, 'projects', `/v1/tasks/${encodeURIComponent(taskID)}/report${query}`, req)); return true }
    try {
      const body = await readBody(req)
      const parsed = JSON.parse(body.toString('utf8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new SyntaxError('invalid report body')
      const fresh = await ensureFreshReportEvidence(sessionLogQuery, parsed as Record<string, unknown>, req)
      if (!fresh.ok) { writeJson(res, fresh.status, fresh.body); return true }
      writeUpstream(res, await upstream(config, identity, 'projects', `/v1/tasks/${encodeURIComponent(taskID)}/report${query}`, req, 'POST', body))
    } catch (error) { writeJson(res, error instanceof RangeError ? 413 : 400, { error: error instanceof Error ? error.message : 'invalid report body' }) }
    return true
  }

  const taskReportConfirm = pathname.match(/^\/lumo\/api\/tasks\/([^/]+)\/report\/confirm$/u)
  if (req.method === 'POST' && taskReportConfirm !== null) {
    const taskID = safeID(taskReportConfirm[1])
    if (taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    const query = new URL(req.url ?? '/', 'http://lumo.local').search
    if (!new URL(req.url ?? '/', 'http://lumo.local').searchParams.get('project_id')) { writeJson(res, 400, { error: 'project_id is required for report authorization' }); return true }
    try { writeUpstream(res, await upstream(config, identity, 'projects', `/v1/tasks/${encodeURIComponent(taskID)}/report/confirm${query}`, req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const reportConfirm = pathname.match(/^\/lumo\/api\/reports\/([^/]+)\/confirm$/u)
  if (req.method === 'POST' && reportConfirm !== null) {
    const reportID = safeID(reportConfirm[1])
    if (reportID === undefined) { writeJson(res, 400, { error: 'invalid report id' }); return true }
    const query = new URL(req.url ?? '/', 'http://lumo.local').search
    if (!new URL(req.url ?? '/', 'http://lumo.local').searchParams.get('project_id')) { writeJson(res, 400, { error: 'project_id is required for report authorization' }); return true }
    try { writeUpstream(res, await upstream(config, identity, 'projects', `/v1/reports/${encodeURIComponent(reportID)}/confirm${query}`, req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const delegationStatus = pathname.match(/^\/lumo\/api\/delegations\/([^/]+)\/status$/u)
  if (req.method === 'POST' && delegationStatus !== null) {
    const taskID = safeID(delegationStatus[1])
    if (taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    try { writeUpstream(res, await upstream(config, identity, 'governance', `/v1/delegations/${encodeURIComponent(taskID)}/status`, req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const delegation = pathname.match(/^\/lumo\/api\/delegations(?:\/([^/]+))?$/u)
  if (delegation !== null && (req.method === 'GET' || req.method === 'POST')) {
    const taskID = delegation[1] === undefined ? undefined : safeID(delegation[1])
    if (delegation[1] !== undefined && taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    if (req.method === 'GET') {
      const query = new URL(req.url ?? '/', 'http://lumo.local').search
      writeUpstream(res, await upstream(config, identity, 'governance', `/v1/delegations${taskID === undefined ? query : `/${encodeURIComponent(taskID)}`}`, req)); return true
    }
    try {
      const body = await readBody(req)
      const created = await upstream(config, identity, 'governance', '/v1/delegations', req, 'POST', body)
      if (!created.ok) { writeUpstream(res, created); return true }
      const payload = (() => { try { const value: unknown = JSON.parse(body.toString('utf8')); return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {} } catch { return {} } })()
      const createdData = typeof created.data === 'object' && created.data !== null ? created.data as Record<string, unknown> : {}
      const task = typeof createdData.task === 'object' && createdData.task !== null ? createdData.task as { id?: unknown } : createdData as { id?: unknown }
      const taskIDValue = typeof task.id === 'string' ? safeID(task.id) : undefined
      const schedule = typeof payload.schedule === 'object' && payload.schedule !== null ? payload.schedule as Record<string, unknown> : undefined
      // New governance owns placement and returns {task, run}. Keep the old
      // proxy-side placement only for older governance nodes, otherwise a UI
      // request would create two scheduler placements for one business task.
      const governanceCreatedRun = typeof createdData.run === 'object' && createdData.run !== null
      if (!governanceCreatedRun && taskIDValue !== undefined && schedule !== undefined) {
        const scheduledBody = Buffer.from(JSON.stringify({
          task_id: taskIDValue,
          cluster_id: typeof schedule.cluster_id === 'string' ? schedule.cluster_id : '',
          requires: Array.isArray(schedule.requires) ? schedule.requires : [],
          priority: typeof schedule.priority === 'number' ? schedule.priority : 0,
          residency: typeof schedule.residency === 'string' ? schedule.residency : '',
          deadline_ms: typeof schedule.deadline_ms === 'number' ? schedule.deadline_ms : 0,
          queue: typeof schedule.queue === 'string' ? schedule.queue : 'delegated',
          weight: typeof schedule.weight === 'number' ? schedule.weight : 1,
          avoid_nodes: Array.isArray(schedule.avoid_nodes) ? schedule.avoid_nodes : [],
        }))
        const scheduled = await upstream(config, identity, 'scheduler', '/v1/placements', req, 'POST', scheduledBody)
        const scheduledData = typeof scheduled.data === 'object' && scheduled.data !== null ? scheduled.data as { node_id?: unknown } : {}
        const statusBody = Buffer.from(JSON.stringify(scheduled.ok
          ? { state: scheduled.status === 202 ? 'QUEUED' : 'QUEUED', scheduler_task_id: taskIDValue, assigned_node_id: typeof scheduledData.node_id === 'string' ? scheduledData.node_id : '' }
          : { state: 'BLOCKED', last_error: upstreamErrorMessage(scheduled.data, scheduled.error ?? 'scheduler unavailable') }))
        const status = await upstream(config, identity, 'governance', `/v1/delegations/${encodeURIComponent(taskIDValue)}/status`, req, 'POST', statusBody)
        if (status.ok) { writeUpstream(res, { ...created, data: status.data }); return true }
      }
      writeUpstream(res, created)
    } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }
  return false
}
