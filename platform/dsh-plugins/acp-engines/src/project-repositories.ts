import { hostname } from 'node:os'
import { isAbsolute, relative, sep } from 'node:path'
import { realpathSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { loadProjectRules } from './project-practice-rules.ts'
import { repositoryEntries, projectCandidate, repositoryId, type ProjectWorkflow, type ProjectGroup } from './project-workflow-model.ts'
import type { RoleRoom } from './role-room-model.ts'
import type { ProjectRepository, ProjectWorktrees } from './project-worktrees.ts'

interface Mapping {
  realm: string; userId: string; projectId: string; hostId: string; revision: number
  primary: string; peers: Array<{ id: string; root: string }>
}

// Only a host administrator can add directories. The renderer can select IDs
// from its exact scope, never provide a path or substitute a machine identity.
function mapping(room: RoleRoom): Mapping | undefined {
  const raw = process.env.LUMO_PROJECT_REPOSITORIES
  if (!raw || !room.projectId || raw.length > 128 * 1024) return
  let entries: Mapping[]
  try { entries = JSON.parse(raw) } catch { return }
  if (!Array.isArray(entries)) return
  const hostId = process.env.LUMO_NODE_ID || hostname()
  const allowed = entries.filter(e => e?.realm === room.realm && e.userId === room.userId && e.projectId === room.projectId
    && e.primary === room.cwd && e.hostId === hostId)
  const m = allowed[0]
  if (!m || allowed.length !== 1 || !Number.isSafeInteger(m.revision) || m.revision < 1 || !Array.isArray(m.peers)
    || !m.peers.length || m.peers.length > 32 || !m.peers.every(p => repositoryId(p?.id) && typeof p.root === 'string' && isAbsolute(p.root))
    || new Set(m.peers.map(p => p.id)).size !== m.peers.length) return
  return m
}

export function repositoryOptions(room: RoleRoom) {
  const m = mapping(room)
  return m && { hostId: m.hostId, revision: m.revision, ids: m.peers.map(p => p.id) }
}

const outside = (a: string, b: string) => {
  const rel = relative(a, b)
  return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)
}

export async function prepareGroup(room: RoleRoom, primary: ProjectRepository, selection: unknown, trees: ProjectWorktrees): Promise<ProjectGroup> {
  const m = mapping(room)
  const picked = selection as ReturnType<typeof repositoryOptions>
  if (!m || !picked || m.hostId !== picked.hostId || picked.revision !== m.revision || !Array.isArray(picked.ids)
    || !picked.ids.length || picked.ids.length > 3 || new Set(picked.ids).size !== picked.ids.length) throw new Error('仓库映射已变化，或选仓数量超出限制')
  const peers: ProjectGroup['peers'] = []
  for (const id of picked.ids) {
    const spec = m.peers.find(p => p.id === id)
    if (!spec || spec.root !== realpathSync(spec.root)) throw new Error('仓库未授权或目录非规范路径')
    const repository = await trees.inspect(spec.root)
    if (repository.root !== spec.root || [primary, ...peers.map(p => p.repository)].some(r =>
      r.commonDir === repository.commonDir || !outside(r.root, repository.root) || !outside(repository.root, r.root))) {
      throw new Error('须使用独立、互不嵌套的 Git 仓库根目录')
    }
    peers.push({ id, repository, rules: await loadProjectRules(repository.root) })
  }
  return { hostId: m.hostId, revision: m.revision, peers, merged: [] }
}

export function assertGroupBinding(room: RoleRoom, run: ProjectWorkflow): void {
  if (!run.group) return
  const m = mapping(room)
  if (!m || run.repository.root !== room.cwd || m.hostId !== run.group.hostId || m.revision !== run.group.revision
    || run.group.peers.some(p => !m.peers.some(entry => p.id === entry.id && p.repository.root === entry.root))) {
    throw new Error('仓库授权、宿主或目录映射已变化，请在获授权的宿主新建流程')
  }
}

export async function verifyGroup(room: RoleRoom, run: ProjectWorkflow, trees: ProjectWorktrees): Promise<void> {
  assertGroupBinding(room, run)
  for (const peer of run.group?.peers ?? []) {
    if (!isDeepStrictEqual(await trees.inspect(peer.repository.root), peer.repository)
      || !isDeepStrictEqual(await loadProjectRules(peer.repository.root), peer.rules)) throw new Error('仓库基线或规范已变化：' + peer.id)
  }
}

export function checkCoverage(run: ProjectWorkflow) {
  if (run.group) for (const { id } of repositoryEntries(run)) {
    if (!run.checks.some(c => (c.repositoryId ?? 'main') === id)) throw new Error('请为每个仓库配置验收命令，缺少：' + id)
  }
}

export function candidatePaths(run: ProjectWorkflow) {
  return Object.fromEntries(repositoryEntries(run).map(({ id, entry }) => {
    if (!entry.integration || !entry.commit) throw new Error('仓库尚未生成集成结果：' + id)
    return [id, { path: entry.integration.path, base: entry.repository.baseCommit, commit: entry.commit }]
  }))
}

// Validate every original and candidate before each explicitly selected
// fast-forward. Recover by observation only; never undo another repo's merge.
export async function integrateGroup(room: RoleRoom, run: ProjectWorkflow, trees: ProjectWorktrees, key: string,
  signal: AbortSignal, target?: string): Promise<void> {
  assertGroupBinding(room, run)
  if (!run.group || run.review?.candidate !== projectCandidate(run)) throw new Error('组合验收版本不一致')
  checkCoverage(run)
  const entries = repositoryEntries(run)
  if (target !== undefined && !entries.some(e => e.id === target)) throw new Error('请选择已验收的仓库')
  const merged: string[] = []
  for (const { id, entry } of entries) {
    if (!entry.integration || !entry.commit || entry.integration.runId !== key || entry.integration.baseCommit !== entry.repository.baseCommit) {
      throw new Error('集成工作区归属不匹配：' + id)
    }
    const status = await trees.integrationStatus(entry.repository, entry.integration, entry.commit)
    if (status === 'merged') merged.push(id)
    else if (run.group.merged.includes(id) || !isDeepStrictEqual(await loadProjectRules(entry.repository.root), entry.rules)) {
      throw new Error('原项目规范或已合入状态发生变化：' + id)
    }
  }
  if (target && !merged.includes(target)) {
    signal.throwIfAborted()
    assertGroupBinding(room, run)
    const selected = entries.find(e => e.id === target)!.entry
    await trees.integrate(selected.repository, selected.integration!, selected.commit!)
    merged.push(target)
  }
  run.group.merged = merged
  run.state = merged.length === entries.length ? 'merged' : 'ready'
  if (run.state === 'merged') run.mergedAt = new Date().toISOString()
  delete run.error
}
