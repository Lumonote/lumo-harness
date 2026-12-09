import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { KvUnitLike, StorageFacetLike } from '../../agent-teams/src/store.ts'
import type { RequestIdentity } from './identity.ts'
import type { CreativeFile, CreativeRecord, CreativeVersion } from './creative-lifecycle-types.ts'

export interface CreativeSessionSnapshot { cwd: string; events: readonly { type: string; seq: number; data: any }[] }
export interface CreativeAttachments {
  saveFile(input: { data: Uint8Array; name?: string }): Promise<{ attachmentId: string; name: string; bytes: number }>
  readFileStream(ref: { attachmentId: string; name: string; bytes: number }, signal?: AbortSignal): AsyncIterable<Uint8Array>
}
export interface CreativeStart { id: string; title: string; sessionId: string; workspacePath: string; outputDirectory: string; sources: Array<{ docId: string; sourceVersion: number }> }
const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u
export function validCreativePath(path: unknown): path is string {
  return typeof path === 'string' && path.length > 0 && path.length <= 512 && !path.startsWith('/') && !/^[A-Za-z]:/u.test(path)
    && !/[\\\u0000-\u001f\u007f]/u.test(path) && path.split('/').every(part => !!part && part !== '.' && part !== '..' && part !== '.git')
}
export class CreativeError extends Error { constructor(message: string, readonly status = 409) { super(message) } }
const keyOf = (identity: Pick<RequestIdentity, 'realm' | 'userId'>, id: string) => sha(JSON.stringify([identity.realm, identity.userId, id]))
const owns = (identity: RequestIdentity, record: CreativeRecord) => record.realm === identity.realm && record.userId === identity.userId && (identity.projectId === undefined || record.projectId === identity.projectId)
const fileDigest = (files: CreativeFile[]) => sha(JSON.stringify(files.map(({ attachment: _attachment, ...file }) => file)))

/** Existing storage hub indexes existing attachment objects. No publication,
 * review or governance state is duplicated by this creative-history projection. */
export class CreativeLifecycle {
  private queue: Promise<unknown> = Promise.resolve()
  constructor(private readonly unit: KvUnitLike, private readonly snapshot: (session: string) => Promise<CreativeSessionSnapshot>,
    private readonly attachments: () => CreativeAttachments | undefined, private readonly cluster = false) {
    if (cluster && !unit.compareAndSetRecord) throw new Error('Creative cluster storage requires atomic CAS')
  }
  private async raw(key: string): Promise<CreativeRecord | undefined> {
    const value = this.unit.getRecord ? await this.unit.getRecord('creations', key) : (await this.unit.loadAll()).tables.creations?.[key]
    if (value === undefined) return undefined
    const row = value as CreativeRecord
    if (!row || !uuid.test(row.id) || typeof row.realm !== 'string' || typeof row.userId !== 'string' || keyOf(row, row.id) !== key
      || !Array.isArray(row.versions) || !validCreativePath(row.outputDirectory) || !Array.isArray(row.sources) || typeof row.sessionId !== 'string'
      || typeof row.workspacePath !== 'string' || typeof row.createdAt !== 'string' || typeof row.updatedAt !== 'string'
      || !Number.isSafeInteger(row.baseSeq) || !['preparing', 'running', 'completed', 'failed'].includes(row.state)
      || row.versions.some((version, index) => version.version !== index + 1 || !Array.isArray(version.files) || !version.files.length
        || version.files.some(file => !validCreativePath(file.path) || !file.path.startsWith(`${row.outputDirectory}/`) || !['source', 'preview', 'export'].includes(file.role)
          || !/^[a-f0-9]{64}$/u.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || !file.attachment || file.bytes !== file.attachment.bytes)
        || version.digest !== fileDigest(version.files))) throw new CreativeError('创作记录损坏', 503)
    return row
  }
  private async write(identity: RequestIdentity, record: CreativeRecord, prior?: CreativeRecord) {
    const key = keyOf(identity, record.id)
    if (this.unit.compareAndSetRecord) {
      if (!await this.unit.compareAndSetRecord('creations', key, prior, record)) throw new CreativeError('创作状态已更新，请重新读取')
    } else {
      if (this.cluster || !isDeepStrictEqual(await this.raw(key), prior)) throw new CreativeError('创作状态已更新，请重新读取')
      await this.unit.putRecord('creations', key, record)
    }
    return record
  }
  private serial<T>(action: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => {}).then(action); this.queue = next.catch(() => {}); return next
  }
  async list(identity: RequestIdentity): Promise<CreativeRecord[]> {
    const all = (await this.unit.loadAll()).tables.creations ?? {}
    const rows: CreativeRecord[] = []
    for (const [key] of Object.entries(all)) { const row = await this.raw(key); if (row && owns(identity, row)) rows.push(row) }
    return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100)
  }
  async get(identity: RequestIdentity, id: string): Promise<CreativeRecord> {
    if (!uuid.test(id)) throw new CreativeError('创作记录 ID 无效', 400)
    const row = await this.raw(keyOf(identity, id))
    if (!row || !owns(identity, row)) throw new CreativeError('创作记录不存在', 404)
    return row
  }
  async start(identity: RequestIdentity, input: CreativeStart): Promise<CreativeRecord> {
    if (!input || !uuid.test(input.id) || typeof input.sessionId !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/u.test(input.sessionId) || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 240
      || !validCreativePath(input.outputDirectory) || typeof input.workspacePath !== 'string' || !Array.isArray(input.sources) || input.sources.length > 20
      || input.sources.some(row => !row || typeof row.docId !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/u.test(row.docId) || !Number.isSafeInteger(row.sourceVersion) || row.sourceVersion < 1)) throw new CreativeError('创作请求无效', 400)
    return this.serial(async () => {
      const prior = await this.raw(keyOf(identity, input.id))
      if (prior) {
        if (prior.sessionId !== input.sessionId || prior.workspacePath !== input.workspacePath || prior.outputDirectory !== input.outputDirectory || prior.title !== input.title.trim() || !isDeepStrictEqual(prior.sources, input.sources) || !owns(identity, prior)) throw new CreativeError('创作请求重试与原记录不一致')
        return prior
      }
      const session = await this.snapshot(input.sessionId), cwd = await realpath(session.cwd)
      if (cwd !== await realpath(input.workspacePath)) throw new CreativeError('创作工作区与会话不一致')
      const time = new Date().toISOString()
      return this.write(identity, { ...input, title: input.title.trim(), workspacePath: cwd, realm: identity.realm, userId: identity.userId,
        ...(identity.projectId ? { projectId: identity.projectId } : {}), createdAt: time, updatedAt: time,
        baseSeq: session.events.reduce((latest, row) => Math.max(latest, row.seq), -1), state: 'preparing', versions: [] })
    })
  }
  async reconcile(identity: RequestIdentity, id: string): Promise<CreativeRecord> {
    return this.serial(async () => {
      const prior = await this.get(identity, id), session = await this.snapshot(prior.sessionId)
      if (await realpath(session.cwd) !== prior.workspacePath) throw new CreativeError('会话工作区已变化')
      const events = session.events.filter(event => event.seq > prior.baseSeq)
      const marker = `创作跟踪 ID：${prior.id}`
      const own = events.findLast(event => event.type === 'user/message' && event.data?.source?.kind === 'user' && Array.isArray(event.data?.content) && event.data.content.some((part: any) => part?.type === 'text' && typeof part.text === 'string' && part.text.split('\n').some((line: string) => line.trim() === marker)))
      if (!own) return prior
      const nextMessage = events.find(row => row.seq > own.seq && row.type === 'user/message' && row.data?.source?.kind === 'user')
      // Public DSH events open the turn before admitting the human message;
      // injected runtime-context user messages are not new human requests.
      const start = events.findLast(row => row.type === 'turn/start' && row.seq < own.seq)
      const nextStart = events.find(row => row.type === 'turn/start' && row.seq > own.seq)
      const relevant = events.filter(row => row.seq > own.seq && (!nextMessage || row.seq < nextMessage.seq))
      const end = relevant.find(row => row.type === 'turn/end' && row.data?.turn === start?.data?.turn)
      // Once another request starts, the current filesystem no longer proves the
      // older turn's output. Already captured immutable versions remain readable.
      if (nextMessage || nextStart) return prior
      if (end && (!start || start.seq < end.seq) && prior.observedEndSeq === end.seq) return prior
      const next = { ...prior, updatedAt: new Date().toISOString() }
      if (!end || start && start.seq > end.seq) { next.state = 'running'; delete next.error }
      else if (end.data?.reason?.kind !== 'completed') { next.observedEndSeq = end.seq; next.state = 'failed'; next.error = '会话未成功完成；已有历史成果仍保留。' }
      else {
        next.observedEndSeq = end.seq
        const turn = end.data.turn
        const successfulTool = start && start.data?.turn === turn && relevant.some(row => row.type === 'tool/result' && row.seq > start.seq && row.seq < end.seq && row.data?.turn === turn && row.data?.message && row.data.message.isError !== true)
        if (!successfulTool) { next.state = 'failed'; next.error = '没有成功工具执行证据，尚不能确认成果。' }
        else try {
          const version = await this.capture(prior, end.seq)
          const last = prior.versions.at(-1)
          next.versions = last?.digest === version.digest ? prior.versions : [...prior.versions, { ...version, version: (last?.version ?? 0) + 1 }]
          next.state = 'completed'; delete next.error
        } catch (error) { next.state = 'failed'; next.error = error instanceof Error ? error.message : '成果验证失败' }
      }
      // No event arrived while the filesystem snapshot was being inspected.
      const latest = await this.snapshot(prior.sessionId)
      if (latest.events.at(-1)?.seq !== session.events.at(-1)?.seq) throw new CreativeError('会话仍在变化，请稍后核对成果')
      return this.write(identity, next, prior)
    })
  }
  private async capture(record: CreativeRecord, seq: number): Promise<CreativeVersion> {
    const attachments = this.attachments()
    if (!attachments) throw new CreativeError('持久化附件服务未就绪', 503)
    const manifestPath = `${record.outputDirectory}/creative-manifest.json`
    const manifestBytes = await readCreativeFile(record.workspacePath, manifestPath, 32_768)
    const manifest = JSON.parse(manifestBytes.toString('utf8')) as { creationId?: unknown; version?: unknown; artifacts?: unknown }
    if (manifest.creationId !== record.id || manifest.version !== 1 || !Array.isArray(manifest.artifacts) || manifest.artifacts.length < 3 || manifest.artifacts.length > 24) throw new CreativeError('成果清单与创作记录不一致')
    const roles = new Set<string>(), paths = new Set<string>(), files: CreativeFile[] = []
    let total = 0
    for (const raw of manifest.artifacts) {
      const row = raw as { role?: string; path?: string }
      if (!row || !['source', 'preview', 'export'].includes(row.role ?? '') || !validCreativePath(row.path) || paths.has(row.path.toLowerCase())) throw new CreativeError('成果清单包含无效或重复文件')
      roles.add(row.role!); paths.add(row.path.toLowerCase())
      const path = `${record.outputDirectory}/${row.path}`, data = await readCreativeFile(record.workspacePath, path, 20 * 1024 * 1024)
      total += data.length
      if (total > 50 * 1024 * 1024) throw new CreativeError('成组成果超过 50 MB')
      const attachment = await attachments.saveFile({ data, name: basename(path) })
      if (attachment.bytes !== data.length) throw new CreativeError('附件保存大小不一致')
      files.push({ role: row.role as CreativeFile['role'], path, sha256: sha(data), bytes: data.length, attachment })
    }
    if (!['source', 'preview', 'export'].every(role => roles.has(role))) throw new CreativeError('成果须包含可编辑源文件、预览和导出')
    if (!(await readCreativeFile(record.workspacePath, manifestPath, 32_768)).equals(manifestBytes)) throw new CreativeError('成果清单在验证期间发生变化')
    for (const file of files) if (sha(await readCreativeFile(record.workspacePath, file.path, 20 * 1024 * 1024)) !== file.sha256) throw new CreativeError('成果文件在验证期间发生变化')
    return { version: 1, digest: fileDigest(files), createdAt: new Date().toISOString(), turnEndSeq: seq, files }
  }
  async content(identity: RequestIdentity, id: string, version: number, index: number): Promise<{ file: CreativeFile; body: Buffer }> {
    const record = await this.get(identity, id), file = record.versions.find(row => row.version === version)?.files[index]
    if (!file) throw new CreativeError('成果版本或文件不存在', 404)
    const attachments = this.attachments(); if (!attachments) throw new CreativeError('附件服务未就绪', 503)
    const chunks: Buffer[] = []; let length = 0
    for await (const chunk of attachments.readFileStream(file.attachment)) { length += chunk.length; if (length > file.bytes) throw new CreativeError('成果大小不一致'); chunks.push(Buffer.from(chunk)) }
    const body = Buffer.concat(chunks)
    if (body.length !== file.bytes || sha(body) !== file.sha256) throw new CreativeError('成果摘要验证失败')
    return { file, body }
  }
  async close() { await this.queue; await this.unit.close() }
  async observeSession(sessionId: string): Promise<void> {
    const all = (await this.unit.loadAll()).tables.creations ?? {}
    for (const key of Object.keys(all)) {
      const record = await this.raw(key)
      if (!record || record.sessionId !== sessionId) continue
      await this.reconcile({ realm: record.realm, userId: record.userId, roles: [], ...(record.projectId ? { projectId: record.projectId } : {}) }, record.id)
    }
  }
}

/** Every component must remain beneath the authoritative session cwd. */
export async function readCreativeFile(cwd: string, path: string, maxBytes: number): Promise<Buffer> {
  if (!validCreativePath(path)) throw new CreativeError('成果路径越界', 400)
  const root = await realpath(cwd), parts = path.split('/'); let cursor = root, expected: Awaited<ReturnType<typeof lstat>> | undefined
  for (let i = 0; i < parts.length; i++) {
    cursor = join(cursor, parts[i]!)
    const info = await lstat(cursor)
    if (info.isSymbolicLink() || (i < parts.length - 1 ? !info.isDirectory() : !info.isFile() || info.size > maxBytes)) throw new CreativeError('成果路径包含链接、特殊文件或超限内容')
    expected = info
  }
  if (await realpath(cursor) !== resolve(root, path)) throw new CreativeError('成果路径已变化')
  const handle = await open(cursor, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const before = await handle.stat(), buffer = Buffer.alloc(Math.min(maxBytes + 1, before.size + 1))
    if (!expected || expected.dev !== before.dev || expected.ino !== before.ino) throw new CreativeError('成果路径在打开期间发生变化')
    let length = 0
    while (length < buffer.length) { const read = await handle.read(buffer, length, buffer.length - length, length); if (!read.bytesRead) break; length += read.bytesRead }
    const bytes = buffer.subarray(0, length), after = await handle.stat()
    if (!before.isFile() || !bytes.length || bytes.length > maxBytes || before.size !== after.size || before.mtimeMs !== after.mtimeMs || bytes.length !== after.size) throw new CreativeError('成果文件为空、超限或读取期间发生变化')
    const current = await lstat(cursor)
    if (current.isSymbolicLink() || current.dev !== after.dev || current.ino !== after.ino || await realpath(cursor) !== resolve(root, path)) throw new CreativeError('成果路径在读取期间发生变化')
    return bytes
  } finally { await handle.close() }
}

export async function readCreativeSession(ctx: Pick<Context, 'get'>, ref: string): Promise<CreativeSessionSnapshot> {
  const live = (ctx.get('sessions') as unknown as { get(id: string): { header: { cwd?: string }; snapshotEvents(): CreativeSessionSnapshot['events'] } | undefined } | undefined)?.get(ref)
  if (live?.header.cwd) return { cwd: live.header.cwd, events: live.snapshotEvents() }
  const persistence = ctx.get('sessionPersistence') as unknown as { open(id: string, mode: 'read'): Promise<{ header: { cwd?: string }; read(): Promise<{ events: CreativeSessionSnapshot['events'] }>; close(): Promise<void> }> } | undefined
  if (!persistence) throw new CreativeError('会话记录尚不可读', 503)
  const handle = await persistence.open(ref, 'read')
  try { const data = await handle.read(); if (!handle.header.cwd) throw new CreativeError('会话没有真实工作区'); return { cwd: handle.header.cwd, events: data.events } } finally { await handle.close() }
}

export function registerCreativeLifecycle(ctx: Context, local: boolean): void {
  const backendName = local ? 'sqlite' : 'pg'
  ctx.inject(['storage', `storage.backend.${backendName}`], storageCtx => {
    const backend = (storageCtx.get('storage') as { backend: { get(name: string): StorageFacetLike | undefined } }).backend.get(backendName)
    if (!backend) return
    let disposed = false, service: CreativeLifecycle | undefined
    const opening = backend.kv.open({ name: 'lumo_creative_history', version: 1, tables: ['creations'], hasGlobal: false, layout: 'per-record' }).then(unit => {
      service = new CreativeLifecycle(unit, ref => readCreativeSession(storageCtx, ref), () => storageCtx.get('attachments') as unknown as CreativeAttachments | undefined, !local)
      if (disposed) return service.close()
      storageCtx.provide('creativeLifecycle', service)
      storageCtx.on('session/event', (session, event) => {
        if (['user/message', 'turn/start', 'turn/end'].includes(event.type)) void service?.observeSession(String(session.id)).catch(error => storageCtx.logger.warn('Creative event reconciliation deferred: %s', error))
      })
    }).catch(error => storageCtx.logger.warn('Creative lifecycle storage unavailable: %s', error))
    storageCtx.effect(() => async () => { disposed = true; await opening; await service?.close() })
  })
}
declare module '@deepseek-ai/cordis' { interface Context { creativeLifecycle: CreativeLifecycle } }
