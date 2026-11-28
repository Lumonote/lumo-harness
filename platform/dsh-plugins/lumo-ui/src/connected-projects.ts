import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import type { RequestIdentity } from './identity.ts'
import { ConnectedServers, ConnectionError } from './connected-servers.ts'
import { ProjectWorktrees, type ProjectRepository } from '../../acp-engines/src/project-worktrees.ts'
import { promptContext, type PromptContext } from '../../acp-engines/src/prompt-context.ts'
import { projectFileBlocks } from '../../acp-engines/src/project-files.ts'

export interface ConnectedProject extends PromptContext {
  id: string; connectionId: string; realm: string; userId: string; projectId: string; projectName: string
  repository: string; revision: string; workspaceRoot: string; snapshot: ProjectRepository
  engineId: string; modelId?: string; enabled: boolean; createdAt: string; updatedAt: string
}
interface StoredBinding extends ConnectedProject { owner: string }
const owner = (identity: RequestIdentity) => JSON.stringify([identity.realm, identity.userId])
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/u.test(value)
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
const repository = (value: unknown): value is string => typeof value === 'string' && value.length <= 200 && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(value) && !value.split('/').some(part => part === '.' || part === '..')
const snapshotValid = (value: ProjectRepository | undefined, root: string, revision: string) => value && value.root === root && typeof value.commonDir === 'string' && isAbsolute(value.commonDir) && typeof value.branch === 'string' && value.branch.length > 0 && !/[\x00-\x1f]/u.test(value.branch) && value.baseCommit === revision && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(revision)

/** Directory bindings are local consent; remote task contents can never introduce a local path. */
export class ConnectedProjects {
  private rows: StoredBinding[] = []
  constructor(private readonly file: string, private readonly servers: ConnectedServers, private readonly worktrees = new ProjectWorktrees()) {
    if (existsSync(file)) {
      const data: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (!Array.isArray(data) || data.length > 1000 || data.some(row => !hash(row?.id) || !hash(row.connectionId) || !identifier(row.projectId) || !identifier(row.realm) || !identifier(row.userId) || !identifier(row.engineId) || !repository(row.repository) || typeof row.owner !== 'string' || typeof row.workspaceRoot !== 'string' || !isAbsolute(row.workspaceRoot) || !snapshotValid(row.snapshot, row.workspaceRoot, row.revision) || typeof row.enabled !== 'boolean' || typeof row.projectName !== 'string' || typeof row.createdAt !== 'string' || typeof row.updatedAt !== 'string' || (row.modelId !== undefined && (typeof row.modelId !== 'string' || row.modelId.length > 200)))) throw new Error('项目绑定存储损坏，已保留原文件')
      if (new Set(data.map(row => JSON.stringify([row.owner, row.id]))).size !== data.length) throw new Error('项目绑定存储损坏，已保留原文件')
      data.forEach(row => promptContext(row))
      this.rows = data
    }
  }
  private save() { mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 }); const temp = `${this.file}.${randomUUID()}.tmp`; writeFileSync(temp, JSON.stringify(this.rows), { mode: 0o600 }); renameSync(temp, this.file) }
  private async inspect(root: string) {
    try { return await this.worktrees.inspect(root) }
    catch { throw new ConnectionError(409, '本机目录须为已提交且没有待保存改动的 Git 分支，请核对仓库后重试') }
  }
  list(identity: RequestIdentity, connectionId?: string): ConnectedProject[] {
    return this.rows.filter(row => row.owner === owner(identity) && (!connectionId || row.connectionId === connectionId)).map(({ owner: _owner, ...value }) => structuredClone(value))
  }
  async authorize(identity: RequestIdentity, connectionId: string, projectId: string): Promise<{ name: string; realm: string; userId: string }> {
    if (!identifier(projectId)) throw new ConnectionError(422, '项目标识无效')
    const connection = await this.servers.verify(identity, connectionId)
    const response = await this.servers.forward(identity, connectionId, `/lumo/api/projects/${encodeURIComponent(projectId)}`)
    if (response.status !== 200) throw new ConnectionError(response.status, '当前账号不能访问该服务器项目')
    const body = JSON.parse(response.body.toString()) as { project?: { id: string; name: string; status: string }; id?: string; name?: string; status?: string }
    const project = body.project ?? body
    if (project.id !== projectId || project.status !== 'active' || typeof project.name !== 'string') throw new ConnectionError(409, '项目已归档或服务器返回的项目身份不匹配')
    return { name: project.name, realm: connection.account.realm, userId: connection.account.userId }
  }
  async bind(identity: RequestIdentity, connectionId: string, input: Record<string, unknown>): Promise<ConnectedProject> {
    if (!identifier(input.projectId) || !identifier(input.engineId) || typeof input.cwd !== 'string' || !isAbsolute(input.cwd)
      || !repository(input.repository) || (input.modelId !== undefined && (typeof input.modelId !== 'string' || input.modelId.length > 200))) throw new ConnectionError(422, '请选择项目、本机 Git 根目录、仓库身份和开发工具')
    const permission = await this.authorize(identity, connectionId, input.projectId)
    const snapshot = await this.inspect(input.cwd)
    if (snapshot.root !== realpathSync(input.cwd)) throw new ConnectionError(422, '请选择 Git 仓库根目录')
    let context: PromptContext
    try { context = promptContext(input); projectFileBlocks(snapshot.root, context.files ?? []) }
    catch { throw new ConnectionError(422, '请选择最多 4 个有效 Skill 和 8 个仓库内可读取文件') }
    const latest = await this.authorize(identity, connectionId, input.projectId)
    if (latest.realm !== permission.realm || latest.userId !== permission.userId) throw new ConnectionError(403, '项目绑定账号已变化')
    const id = createHash('sha256').update(JSON.stringify([connectionId, permission.realm, permission.userId, input.projectId])).digest('hex')
    const previous = this.rows.find(r => r.id === id && r.owner === owner(identity))
    const at = new Date().toISOString()
    const row: StoredBinding = { id, owner: owner(identity), connectionId, realm: permission.realm, userId: permission.userId, projectId: input.projectId, projectName: permission.name,
      workspaceRoot: snapshot.root, snapshot, revision: snapshot.baseCommit, repository: input.repository, engineId: input.engineId, ...(input.modelId ? { modelId: input.modelId as string } : {}), ...context, enabled: input.enabled === true, createdAt: previous?.createdAt ?? at, updatedAt: at }
    this.rows = [...this.rows.filter(r => r.id !== id || r.owner !== row.owner), row]; this.save()
    const { owner: _owner, ...binding } = row; return structuredClone(binding)
  }
  remove(identity: RequestIdentity, id: string) { this.rows = this.rows.filter(r => r.id !== id || r.owner !== owner(identity)); this.save() }
  async resolve(identity: RequestIdentity, connectionId: string, projectId: string): Promise<ConnectedProject> {
    const currentRow = () => this.rows.find(b => b.owner === owner(identity) && b.connectionId === connectionId && b.projectId === projectId)
    const binding = currentRow()
    if (!binding?.enabled) throw new ConnectionError(403, '此项目尚未授权本机受管执行')
    const current = await this.authorize(identity, connectionId, projectId)
    if (current.realm !== binding.realm || current.userId !== binding.userId) throw new ConnectionError(403, '项目绑定账号已变化')
    const snapshot = await this.inspect(binding.workspaceRoot)
    if (JSON.stringify(snapshot) !== JSON.stringify(binding.snapshot)) throw new ConnectionError(409, '本机仓库版本已变化，请核对后更新项目绑定')
    await this.authorize(identity, connectionId, projectId)
    if (currentRow() !== binding || !binding.enabled) throw new ConnectionError(403, '本机项目绑定已撤销或变化，请重新操作')
    const { owner: _owner, ...value } = binding; return structuredClone(value)
  }
}
