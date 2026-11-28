import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AcpEngines } from '../../acp-engines/src/embed.ts'
import type { ConversationAsks } from '../../acp-engines/src/routes.ts'
import type { RequestIdentity } from './identity.ts'
import { ConnectedServers, ConnectionError } from './connected-servers.ts'
import { ConnectedProjects } from './connected-projects.ts'
import { startConnectedTaskRunner } from './connected-task-runner.ts'

type Runner = Awaited<ReturnType<typeof startConnectedTaskRunner>>
interface Consent { connectionId: string; identity: RequestIdentity }
interface Active { runner: Runner; consent: Consent; origin: string; realm: string; userId: string }
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const key = (identity: RequestIdentity, id: string) => hash([identity.realm, identity.userId, id])
const write = (file: string, value: unknown) => { const temp = `${file}.${randomUUID()}.tmp`; writeFileSync(temp, JSON.stringify(value), { mode: 0o600 }); renameSync(temp, file) }

/** Enables only explicitly consented server/project bindings; restart never opts a new server in. */
export class ConnectedRunners {
  private readonly live = new Map<string, Active>()
  private readonly errors = new Map<string, string>()
  private readonly pending = new Map<string, Promise<unknown>>()
  private consents: Consent[] = []
  private readonly file: string
  private readonly socketDir: string
  private readonly timer: ReturnType<typeof setInterval>
  private closed = false
  private readonly generation = randomUUID().replaceAll('-', '').slice(0, 8)
  constructor(private readonly options: { stateDir: string; servers: ConnectedServers; projects: ConnectedProjects; engines: AcpEngines; conversationAsks?: ConversationAsks | undefined }, private readonly start = startConnectedTaskRunner) {
    mkdirSync(options.stateDir, { recursive: true, mode: 0o700 })
    this.file = join(options.stateDir, 'connected-runner-consents.json')
    // macOS TMPDIR is too long for sockaddr_un.sun_path (104 bytes).
    this.socketDir = join('/tmp', `lumo-runners-${hash([options.stateDir, process.getuid?.()]).slice(0, 16)}`)
    if (existsSync(this.socketDir) && (lstatSync(this.socketDir).isSymbolicLink() || !lstatSync(this.socketDir).isDirectory() || (process.getuid && lstatSync(this.socketDir).uid !== process.getuid()))) throw Error('本机运行器目录不属于当前用户')
    mkdirSync(this.socketDir, { recursive: true, mode: 0o700 }); chmodSync(this.socketDir, 0o700)
    if (existsSync(this.file)) {
      const stored: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
      if (!Array.isArray(stored) || stored.length > 100 || stored.some(c => !/^[a-f0-9]{64}$/u.test(c?.connectionId) || !c.identity || typeof c.identity.realm !== 'string' || typeof c.identity.userId !== 'string' || !Array.isArray(c.identity.roles))) throw Error('本机运行器授权记录损坏，已保留原文件')
      this.consents = stored
    }
    this.publish()
    this.timer = setInterval(() => { try { this.publish() } catch { /* A stale registry fails closed in the desktop shell. */ } }, 5_000); this.timer.unref()
  }
  async restore(): Promise<void> { await Promise.allSettled(this.consents.map(c => this.enable(c.identity, c.connectionId))) }
  status(identity: RequestIdentity, id: string) {
    const k = key(identity, id), current = this.live.get(k)
    return { enabled: this.consents.some(c => key(c.identity, c.connectionId) === k), ready: current?.runner.status().ready === true, active: current?.runner.status().active ?? 0, socketPath: current?.runner.status().socketPath ?? '', error: this.errors.get(k) ?? '', connectionId: id }
  }
  async execution(identity: RequestIdentity, id: string, taskId: string, runId: string) {
    await this.options.servers.verify(identity, id)
    const runner = this.live.get(key(identity, id))?.runner
    const execution = runner ? await runner.inspect(taskId, runId) : undefined
    return { executions: execution ? [execution] : [], identity: { realm: identity.realm, userId: identity.userId, roles: [...identity.roles] } }
  }
  async answer(identity: RequestIdentity, id: string, body: Record<string, unknown>) {
    if (!['taskId', 'runId', 'askId', 'value'].every(field => typeof body[field] === 'string' && (body[field] as string).length > 0 && (body[field] as string).length <= 512)) throw new ConnectionError(422, '本机审批请求无效')
    await this.options.servers.verify(identity, id)
    const runner = this.live.get(key(identity, id))?.runner
    if (!runner) throw new ConnectionError(409, '本机运行器尚未就绪')
    return runner.answer(body.taskId as string, body.runId as string, body.askId as string, body.value as string)
  }
  async enable(identity: RequestIdentity, id: string): Promise<ReturnType<ConnectedRunners['status']>> {
    const k = key(identity, id), existing = this.pending.get(k)
    if (existing) { await existing; return this.status(identity, id) }
    const operation = this.open(identity, id)
    this.pending.set(k, operation)
    try { await operation } finally { this.pending.delete(k) }
    return this.status(identity, id)
  }
  private async open(identity: RequestIdentity, id: string) {
    if (this.closed) throw new ConnectionError(503, '本机运行器正在关闭')
    const k = key(identity, id)
    if (this.live.has(k)) return
    try {
      const server = await this.options.servers.verify(identity, id)
      if (!this.options.projects.list(identity, id).some(binding => binding.enabled && binding.realm === server.account.realm && binding.userId === server.account.userId)) throw new ConnectionError(409, '请先绑定并授权至少一个服务器项目')
      const runner = await this.start({ ...this.options, identity, connectionId: id, stateDir: join(this.options.stateDir, 'connected-tasks', k), socketPath: join(this.socketDir, `${k.slice(0, 24)}-${this.generation}.sock`) })
      if (this.closed) { await runner.stop(); throw new ConnectionError(503, '本机运行器已关闭') }
      const consent = { identity: { realm: identity.realm, userId: identity.userId, roles: [...identity.roles] }, connectionId: id }
      const consents = [...this.consents.filter(c => key(c.identity, c.connectionId) !== k), consent]
      try { write(this.file, consents) } catch (error) { await runner.stop(); throw error }
      this.consents = consents
      this.live.set(k, { runner, consent, origin: server.origin, realm: server.account.realm, userId: server.account.userId })
      this.errors.delete(k); this.publish()
    } catch (error) { this.errors.set(k, error instanceof ConnectionError ? error.message : '本机运行器启动失败，请检查项目和运行包'); throw error }
  }
  async disable(identity: RequestIdentity, id: string): Promise<void> {
    const k = key(identity, id)
    await this.pending.get(k)?.catch(() => {})
    const consents = this.consents.filter(c => key(c.identity, c.connectionId) !== k)
    write(this.file, consents); this.consents = consents
    const active = this.live.get(k); if (active) await active.runner.stop()
    this.live.delete(k); this.errors.delete(k); this.publish()
  }
  private publish() {
    const runners = [...this.live.values()].map(value => ({ origin: value.origin, realm: value.realm, userId: value.userId, ...value.runner.status() }))
    write(join(this.options.stateDir, 'connected-runners.json'), { version: 1, pid: process.pid, updatedAtMs: Date.now(), runners })
  }
  async close(): Promise<void> {
    this.closed = true; clearInterval(this.timer)
    await Promise.allSettled([...this.pending.values()])
    await Promise.allSettled([...this.live.values()].map(value => value.runner.stop())); this.live.clear(); this.publish()
  }
}
