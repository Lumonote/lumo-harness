import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProjectTask } from '../src/project-workflow-model.ts'
import { taskOverlaps } from '../src/project-workflow-overlaps.ts'
import { ProjectWorktrees, type ProjectChanges } from '../src/project-worktrees.ts'

const directories: string[] = []
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
}).trim()
afterEach(() => directories.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })))

async function fixture(file = 'original.txt') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lumo-rework-')))
  directories.push(root)
  git(root, 'init', '-b', 'main')
  git(root, 'config', 'user.name', 'Developer')
  git(root, 'config', 'user.email', 'developer@example.invalid')
  git(root, 'config', 'commit.gpgSign', 'false')
  writeFileSync(join(root, file), 'original\n')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'Initial')
  const manager = new ProjectWorktrees()
  const repo = await manager.inspect(root)
  async function change(id: string, path: string, content: string, base = repo.baseCommit) {
    const workspace = await manager.create(repo, 'test', id, base)
    writeFileSync(join(workspace.path, path), content)
    return { workspace, changes: await manager.collect(repo, workspace, id) }
  }
  return { manager, repo, change }
}

function task(id: string, changes: ProjectChanges, repositoryId?: string): ProjectTask {
  return { id, title: id, instruction: id, roleId: 'developer', routingReason: 'test', dependsOn: [], capabilities: [],
    acceptanceCriteria: [], state: 'completed', changes, ...(repositoryId ? { repositoryId } : {}) }
}

describe('reworking project tasks in isolated Git worktrees', { timeout: 60_000 }, () => {
  it('revalidates the saved worktree, checkout, branch and exact clean commit across restarts', async () => {
    const { manager, repo } = await fixture()
    const task = await manager.create(repo, 'test', 'task-alpha')
    await new ProjectWorktrees().verifyTask(repo, task, repo.baseCommit)
    const other = await fixture()
    await expect(manager.verifyTask(other.repo, task, repo.baseCommit)).rejects.toThrow('路径无效')
    await expect(manager.verifyTask(repo, task, 'HEAD')).rejects.toThrow('任务提交无效')
    writeFileSync(join(task.path, 'pending'), 'keep me')
    await expect(manager.verifyTask(repo, task, repo.baseCommit)).rejects.toThrow('未提交')
    git(task.path, 'add', '.')
    await expect(manager.verifyTask(repo, task, repo.baseCommit)).rejects.toThrow('未提交')
    git(task.path, 'commit', '-m', 'An extra commit')
    const head = git(task.path, 'rev-parse', 'HEAD')
    await expect(manager.verifyTask(repo, task, repo.baseCommit)).rejects.toThrow('HEAD 已变化')
    await expect(manager.verifyTask(repo, { ...task, baseCommit: head }, head)).rejects.toThrow('创建记录不符')
    git(task.path, 'checkout', '-b', 'other-branch')
    await expect(manager.verifyTask(repo, task, head)).rejects.toThrow('分支已切换')
    expect(readFileSync(join(task.path, 'pending'), 'utf8')).toBe('keep me')
  })

  it('seeds a fresh round only from a descendant of its own dependency base and keeps both revisions intact', async () => {
    const { repo, manager, change } = await fixture()
    const dependency = await change('task-dep', 'dependency', 'dep')
    const base = dependency.changes.head
    const previous = await change('task-alpha', 'first', 'first round', base)
    await manager.verifyTask(repo, previous.workspace, previous.changes.head)
    const next = await manager.create(repo, 'test', 'task-alpha-r1', base)
    await manager.restoreTask(repo, next, base)
    await expect(manager.restoreTask(repo, next, repo.baseCommit)).rejects.toThrow('不属于当前任务基线')
    await expect(manager.restoreTask(repo, next, git(repo.root, 'rev-parse', 'HEAD:original.txt'))).rejects.toThrow('不属于当前任务基线')
    writeFileSync(join(next.path, 'temp'), 'preserve')
    await expect(manager.restoreTask(repo, next, previous.changes.head)).rejects.toThrow('未提交')
    expect(readFileSync(join(next.path, 'temp'), 'utf8')).toBe('preserve')
    rmSync(join(next.path, 'temp'))
    await manager.restoreTask(repo, next, previous.changes.head)
    expect(readFileSync(join(next.path, 'first'), 'utf8')).toBe('first round')
    await expect(manager.restoreTask(repo, next, previous.changes.head)).rejects.toThrow('HEAD 已变化')
    writeFileSync(join(next.path, 'second'), 'new round')
    const updated = await manager.collect(repo, next, 'Second round')
    expect(updated.files).toEqual(['first', 'second'])
    expect(updated.diff).toContain('first round')
    expect(updated.diff).toContain('new round')
    await manager.verifyTask(repo, previous.workspace, previous.changes.head)
    expect(git(repo.root, 'rev-parse', 'HEAD')).toBe(repo.baseCommit)
  })

  it('preserves both ends of renames, distinguishes repositories and lets Git merge shared paths cleanly', async () => {
    const source = '原名\t第一行\n第二行', dest = ' renamed\nfile'
    const { repo, manager, change } = await fixture(source)
    const rename = await manager.create(repo, 'test', 'task-rename')
    renameSync(join(rename.path, source), join(rename.path, dest))
    const renamed = await manager.collect(repo, rename, 'Rename')
    expect(renamed.files.sort()).toEqual([source, dest].sort())
    const edited = await change('task-edit', source, 'updated\n')
    const tasks = [task('rename', renamed), task('edit', edited.changes), task('peer', edited.changes, 'lib')]
    expect(taskOverlaps([...tasks, tasks[1]!])).toEqual([{ repositoryId: 'main', file: source, taskIds: ['rename', 'edit'] }])
    const merged = await manager.merge(repo, 'test', [renamed.head, edited.changes.head], 'integration-r1')
    expect(merged.state).toBe('ready')
    expect(merged.conflicts).toEqual([])
    expect(readFileSync(join(merged.workspace.path, dest), 'utf8')).toBe('updated\n')
    expect(await manager.integrationStatus(repo, merged.workspace, merged.commit)).toBe('pending')
    await manager.integrate(repo, merged.workspace, merged.commit)
    expect(await manager.integrationStatus(repo, merged.workspace, merged.commit)).toBe('merged')
    expect(readFileSync(join(repo.root, dest), 'utf8')).toBe('updated\n')
  })

  it('identifies the actual unmerged path once and preserves the failed integration across rounds', async () => {
    const file = 'a\tb\n冲突'
    const { repo, manager, change } = await fixture(file)
    const a = await change('task-a', file, 'a\n'), b = await change('task-b', file, 'b\n')
    const commits = [a.changes.head, b.changes.head]
    const result = await manager.merge(repo, 'test', commits)
    expect(result.state).toBe('conflict')
    expect(result.conflicts).toEqual([file])
    const before = git(result.workspace.path, 'ls-files', '--unmerged')
    expect(before).not.toBe('')
    expect((await manager.merge(repo, 'test', commits)).conflicts).toEqual([file])
    await expect(manager.collect(repo, result.workspace)).rejects.toThrow('未解决的合并冲突')
    const retry = await manager.merge(repo, 'test', [a.changes.head], 'integration-r8')
    expect(retry.state).toBe('ready')
    expect(await manager.integrationStatus(repo, retry.workspace, retry.commit)).toBe('pending')
    expect(git(result.workspace.path, 'ls-files', '--unmerged')).toBe(before)
    expect(git(repo.root, 'rev-parse', 'HEAD')).toBe(repo.baseCommit)
  })

  it('does not label a failing merge hook as a file conflict', async () => {
    const { repo, manager, change } = await fixture()
    const result = await change('task-a', 'added', 'code')
    const hook = join(repo.commonDir, 'hooks', 'pre-merge-commit')
    writeFileSync(hook, '#!/bin/sh\necho hook-declined >&2\nexit 1\n')
    chmodSync(hook, 0o755)
    await expect(manager.merge(repo, 'test', [result.changes.head])).rejects.toThrow('hook-declined')
    expect(git(repo.root, 'rev-parse', 'HEAD')).toBe(repo.baseCommit)
  })

  it('checks the whole set of commit IDs before merging and never overwrites an ignored local file', async () => {
    const { repo, manager, change } = await fixture()
    const { changes } = await change('task-local', 'local.txt', 'new version')
    git(repo.root, 'tag', '-a', 'v1', changes.head, '-m', 'Test tag')
    const tag = git(repo.root, 'rev-parse', 'refs/tags/v1')
    await expect(manager.create(repo, 'test', 'task-invalid', tag)).rejects.toThrow('任务基线')
    await expect(manager.merge(repo, 'test', [changes.head, tag])).rejects.toThrow('待合并提交')
    const candidate = await manager.create(repo, 'test', 'integration')
    expect(git(candidate.path, 'rev-parse', 'HEAD')).toBe(repo.baseCommit)
    const merged = await manager.merge(repo, 'test', [changes.head])
    const next = await manager.create(repo, 'test', 'task-local-r1')
    writeFileSync(join(repo.commonDir, 'info', 'exclude'), 'local.txt\n')
    for (const cwd of [repo.root, next.path]) writeFileSync(join(cwd, 'local.txt'), 'local data')
    await expect(manager.restoreTask(repo, next, changes.head)).rejects.toThrow()
    await expect(manager.integrate(repo, merged.workspace, merged.commit)).rejects.toThrow()
    for (const cwd of [repo.root, next.path]) {
      expect(git(cwd, 'rev-parse', 'HEAD')).toBe(repo.baseCommit)
      expect(readFileSync(join(cwd, 'local.txt'), 'utf8')).toBe('local data')
    }
  })

  it('handles cancelled staged edits, literal dash paths and oversized patches without descending into nested repositories', async () => {
    const { repo, manager } = await fixture()
    const workspace = await manager.create(repo, 'test', 'task-evidence')
    const original = join(workspace.path, 'original.txt')
    writeFileSync(original, 'staged')
    git(workspace.path, 'add', '.')
    writeFileSync(original, 'original\n')
    const empty = await manager.collect(repo, workspace, 'Cancelled edits')
    expect(empty.commit).toBeUndefined()
    expect(empty.files).toEqual([])
    expect(empty.head).toBe(repo.baseCommit)
    writeFileSync(join(workspace.path, '-'), 'literal dash file\n')
    writeFileSync(join(workspace.path, 'a\nb'), 'line\n'.repeat(100_000))
    const preview = await manager.collect(repo, workspace)
    expect(preview.files).toEqual(['-', 'a\nb'])
    expect(preview.diff).toContain('literal dash file')
    expect(preview.truncated).toBe(true)
    expect(preview.diff.length).toBe(64 * 1024)
    expect(preview.stat).toContain(JSON.stringify('a\nb'))
    const nested = join(workspace.path, 'nested')
    mkdirSync(nested)
    git(nested, 'init', '-b', 'main')
    writeFileSync(join(nested, 'not-project-data'), 'private')
    await expect(manager.collect(repo, workspace)).rejects.toThrow('嵌套仓库')
    await expect(manager.collect(repo, workspace, 'Nested')).rejects.toThrow('嵌套仓库')
    expect(git(workspace.path, 'diff', '--cached')).toBe('')
  })
})
