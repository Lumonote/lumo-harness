import { createHash, randomUUID } from 'node:crypto'
import { mkdir, lstat, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { WorktreeLease, WorktreeLeaseRequest, WorktreeLeaseSeam, WorktreeRelease, WorktreeResult } from '../../../shared/seam-contracts/worktree-lease.ts'
import type { ProjectWorkspaceBinding } from '../../../shared/seam-contracts/subagent-host.ts'
import { runKeyOf } from '../../../shared/seam-contracts/subagent-host.ts'
import { resolveProjectWorkspace } from './project-workspace.ts'
import { openApprovedRepository } from './controlled-repository.ts'
import { captureWorktreeResult, validateWorktreeResult } from './worktree-result.ts'

declare module '@deepseek-ai/cordis' { interface Context { worktreeLease: WorktreeLeaseSeam } }

/** Node-local provisioner. The lease is recoverable from disk after a process restart.
 * Never accepts a shell command, branch or path from a task. Git hooks are disabled
 * by the shared approved-repository runner. Dirty output is intentionally retained. */
export class GitWorktreeLease implements WorktreeLeaseSeam {
  private readonly operations = new Map<string, Promise<unknown>>()
  constructor(private readonly bindings: readonly ProjectWorkspaceBinding[]) {}

  private serial<T>(id: string, action: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(id) ?? Promise.resolve()
    const current = previous.catch(() => {}).then(action)
    this.operations.set(id, current)
    void current.finally(() => { if (this.operations.get(id) === current) this.operations.delete(id) }).catch(() => {})
    return current
  }

  async acquire(request: WorktreeLeaseRequest): Promise<WorktreeLease> {
    const key = runKeyOf(request.realm, request.taskId)
    const root = await resolveProjectWorkspace(request.realm, request.project, this.bindings)
    if (!root) throw new Error('Worktree isolation requires an authorized project workspace')
    const id = createHash('sha256').update(key).update('\0').update(request.project.projectId).digest('hex')
    return this.serial(id, async () => {
      const { git } = await openApprovedRepository({ root, baseCommit: request.project.revision }, new AbortController().signal)
      const container = join(root, '.lumo-worktrees')
      await mkdir(container, { recursive: true, mode: 0o700 })
      if ((await lstat(container)).isSymbolicLink() || await realpath(container) !== container) throw new Error('Worktree directory must not be a symlink')
      const path = join(container, id), record = join(container, id + '.json')
      try { await lstat(join(container, id + '.result.json')); throw new Error('Worktree execution is finalized; create a new task to preserve its reviewed version') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      const branch = 'lumo/task-' + id
      const lease: WorktreeLease = { id, taskId: request.taskId, realm: request.realm, path, branch, revision: request.project.revision,
        projectId: request.project.projectId, repository: request.project.repository, ...(request.origin ? { origin: request.origin } : {}) }
      try {
        const existing = JSON.parse(await readFile(record, 'utf8')) as WorktreeLease
        if (JSON.stringify(existing) !== JSON.stringify(lease)) throw new Error('Worktree lease identity conflicts with its durable record')
        const registered = (await git(['worktree', 'list', '--porcelain'])).toString('utf8')
        if (!registered.split('\n\n').some(block => block.includes('worktree ' + path + '\n') && block.includes('branch refs/heads/' + branch))) throw new Error('Worktree lease directory is missing or changed')
        return lease
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      // A crash after git add but before the manifest is a conflict, never permission
      // to delete/reuse arbitrary files or discard another execution's output.
      await git(['worktree', 'add', '-b', branch, '--', path, request.project.revision])
      try { await writeFile(record + '.tmp', JSON.stringify(lease), { flag: 'wx', mode: 0o600 }); await rename(record + '.tmp', record) }
      catch (error) { await git(['worktree', 'remove', '--', path]).catch(() => {}); throw error }
      return lease
    })
  }

  async release(lease: WorktreeLease): Promise<WorktreeRelease> {
    return this.serial(lease.id, async () => {
      if (!/^[a-f0-9]{64}$/u.test(lease.id)) throw new Error('Invalid worktree lease')
      const roots = await Promise.all(this.bindings.filter(row => row.realm === lease.realm).map(async binding => ({ binding, root: await realpath(binding.workspaceRoot) })))
      const binding = roots.find(row => join(row.root, '.lumo-worktrees', lease.id) === lease.path)?.binding
      if (!binding) throw new Error('Worktree lease does not belong to an authorized workspace')
      const { root, git } = await openApprovedRepository({ root: binding.workspaceRoot, baseCommit: binding.revision }, new AbortController().signal)
      const record = join(root, '.lumo-worktrees', lease.id + '.json')
      const directory = join(root, '.lumo-worktrees')
      if ((await lstat(directory)).isSymbolicLink() || await realpath(directory) !== directory) throw new Error('Worktree lease directory changed')
      let saved: WorktreeLease
      try { saved = JSON.parse(await readFile(record, 'utf8')) as WorktreeLease }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        try { await lstat(lease.path) } catch (missing) { if ((missing as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'removed', path: lease.path }; throw missing }
        throw new Error('Worktree exists without its durable lease; recovery requires review')
      }
      if (JSON.stringify(saved) !== JSON.stringify(lease)) throw new Error('Worktree release identity mismatch')
      if ((await lstat(lease.path)).isSymbolicLink() || await realpath(lease.path) !== lease.path) throw new Error('Worktree path changed')
      const resultPath = join(root, '.lumo-worktrees', lease.id + '.result.json')
      try { validateWorktreeResult(JSON.parse(await readFile(resultPath, 'utf8')) as WorktreeResult, lease) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        const result = await captureWorktreeResult(lease, git)
        const temporary = resultPath + '.' + randomUUID() + '.tmp'
        await writeFile(temporary, JSON.stringify(result), { flag: 'wx', mode: 0o600 })
        await rename(temporary, resultPath)
      }
      const status = await git(['-C', lease.path, 'status', '--porcelain', '--untracked-files=all'])
      if (status.length) return { status: 'retained', path: lease.path, reason: 'uncommitted-changes' }
      await git(['worktree', 'remove', '--', lease.path])
      await rm(record)
      // Branches intentionally survive GC: committed task output is a review artifact.
      return { status: 'removed', path: lease.path }
    })
  }

  async results(realm: string, session: string, projectId?: string): Promise<WorktreeResult[]> {
    const found: WorktreeResult[] = []
    for (const binding of this.bindings.filter(row => row.realm === realm && (!projectId || row.projectId === projectId))) {
      const root = await realpath(binding.workspaceRoot), directory = join(root, '.lumo-worktrees')
      let names: string[]
      try {
        if ((await lstat(directory)).isSymbolicLink()) throw new Error('Worktree result directory is a symlink')
        names = await readdir(directory)
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
      for (const name of names.filter(name => /^[a-f0-9]{64}\.result\.json$/u.test(name))) {
        const path = join(directory, name), stat = await lstat(path)
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 12_000_000) throw new Error('Invalid worktree result record')
        const result = validateWorktreeResult(JSON.parse(await readFile(path, 'utf8')) as WorktreeResult), lease = result.lease
        if (lease.realm !== realm || lease.projectId !== binding.projectId || lease.repository !== binding.repository || lease.revision !== binding.revision
          || lease.id !== name.slice(0, 64) || lease.path !== join(directory, lease.id)) throw new Error('Worktree result is outside its binding')
        if (lease.taskId === session || lease.origin?.sessionId === session || lease.origin?.parentSessionId === session) found.push(result)
      }
    }
    return found.sort((a, b) => a.captured_at - b.captured_at).slice(-100)
  }
}

export function registerWorktreeLease(ctx: Context, bindings: readonly ProjectWorkspaceBinding[]): WorktreeLeaseSeam {
  const seam = new GitWorktreeLease(bindings)
  ctx.provide('worktreeLease', seam)
  return seam
}
