import { createHash } from 'node:crypto'
import type { ConnectedServers } from './connected-servers.ts'
import type { RequestIdentity } from './identity.ts'

export interface ConnectedTaskEvidence {
  id: string; realm: string; task_id: string; run_id: string; name: string
  content_type: string; size_bytes: number; sha256: string; created_by: string; status: 'ready'
}
export interface ConnectedTaskEvidenceOptions {
  servers: Pick<ConnectedServers, 'forward'>; identity: RequestIdentity; connectionId: string
  task: { task_id: string; run_id: string }; realm: string; userId: string
  patch: string; output: Record<string, unknown>; signal: AbortSignal
}

const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/u.test(value)
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const unconfirmed = () => new Error('任务产物提交结果未确认；已保留本机工作区，请核对服务器产物，未自动重试上传')

/** Only structured execution identities and digests are exported in a no-change run.
 * Free-form replies, repository URLs, local paths and provider configuration stay out. */
function executionEvidence(options: ConnectedTaskEvidenceOptions): Buffer {
  const { task, realm, userId, output } = options
  const execution: Record<string, unknown> = {}
  if (Number.isSafeInteger(output.attempt) && Number(output.attempt) > 0) execution.attempt = output.attempt
  for (const key of ['project_id', 'worker_id', 'session_ref', 'engine_session_id']) {
    if (identifier(output[key])) execution[key] = output[key]
  }
  for (const key of ['base_commit', 'head_commit']) {
    if (typeof output[key] === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(output[key])) execution[key] = output[key]
  }
  for (const key of ['project_rules_digest', 'context_digest']) {
    if (typeof output[key] === 'string' && /^[a-f0-9]{64}$/u.test(output[key])) execution[key] = output[key]
  }
  return Buffer.from(JSON.stringify({ version: 1, realm, task_id: task.task_id, run_id: task.run_id, created_by: userId, execution }))
}

function decode(body: Buffer): unknown {
  try { return JSON.parse(body.toString('utf8')) } catch { return undefined }
}

/** Cancellation stops local waiting; a POST already sent may still have committed.
 * The caller's durable start record prevents restarting this execution blindly. */
function cancellable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error('任务已取消'))
    signal.addEventListener('abort', abort, { once: true })
    operation.then(value => { signal.removeEventListener('abort', abort); resolve(value) }, error => { signal.removeEventListener('abort', abort); reject(error) })
    if (signal.aborted) abort()
  })
}

export async function uploadConnectedTaskEvidence(options: ConnectedTaskEvidenceOptions): Promise<ConnectedTaskEvidence> {
  const { servers, identity, connectionId, task, realm, userId, patch, signal } = options
  signal.throwIfAborted()
  if (!identifier(task.task_id) || !identifier(task.run_id) || !identifier(realm) || !identifier(userId)
    || !/^[a-f0-9]{64}$/u.test(connectionId) || typeof patch !== 'string' || !object(options.output)) throw new Error('任务产物身份或内容无效')
  const contentType = patch.length ? 'text/x-diff' : 'application/json'
  const body = patch.length ? Buffer.from(patch, 'utf8') : executionEvidence(options)
  if (body.length > 50 * 1024 * 1024) throw new Error('任务产物超过上传大小限制，已保留本机工作区')
  const name = `lumo-task-${task.task_id.slice(0, 48).replace(/[.:]/gu, '_')}-${sha256(JSON.stringify([task.task_id, task.run_id])).slice(0, 32)}.${patch.length ? 'patch' : 'json'}`
  const path = `/lumo/api/tasks/${encodeURIComponent(task.task_id)}/runs/${encodeURIComponent(task.run_id)}/artifacts`
  const expected = { realm, task_id: task.task_id, run_id: task.run_id, name, content_type: contentType,
    size_bytes: body.length, sha256: sha256(body), created_by: userId, status: 'ready' as const }
  const verified = (value: unknown): ConnectedTaskEvidence | undefined => {
    if (!object(value) || !identifier(value.id) || Object.entries(expected).some(([key, wanted]) => value[key] !== wanted)) return undefined
    return { id: value.id, ...expected }
  }
  const recover = async (): Promise<ConnectedTaskEvidence> => {
    signal.throwIfAborted()
    try {
      const result = await cancellable(servers.forward(identity, connectionId, path, 'GET'), signal)
      signal.throwIfAborted()
      const value = decode(result.body)
      if (result.status !== 200 || !object(value) || !Array.isArray(value.artifacts)) throw unconfirmed()
      const matches = value.artifacts.map(verified).filter((value): value is ConnectedTaskEvidence => value !== undefined)
      if (matches.length === 1) return matches[0]!
    } catch { signal.throwIfAborted() }
    throw unconfirmed()
  }
  let result: Awaited<ReturnType<ConnectedServers['forward']>>
  try {
    result = await cancellable(servers.forward(identity, connectionId, path, 'POST', body, {
      'content-type': contentType, 'x-lumo-file-name': encodeURIComponent(name),
    }), signal)
  } catch (error) {
    signal.throwIfAborted()
    const status = object(error) && typeof error.status === 'number' ? error.status : undefined
    if (status && status >= 400 && status < 500 && status !== 408) throw new Error(`服务器拒绝保存任务产物 (${status})`)
    return recover()
  }
  signal.throwIfAborted()
  if (result.status >= 200 && result.status < 300) {
    const artifact = verified(decode(result.body))
    if (artifact) return artifact
  } else if (result.status >= 400 && result.status < 500 && result.status !== 408) {
    throw new Error(`服务器拒绝保存任务产物 (${result.status})`)
  }
  return recover()
}
