import { afterEach, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir, devNull } from 'node:os'
import { join } from 'node:path'
import { GitWorktreeLease } from '../src/worktree-lease.ts'
import { assertStartChildRequest, type ProjectWorkspaceBinding } from '../../../shared/seam-contracts/subagent-host.ts'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
const git = (root: string, ...args: string[]) => execFileSync('git', ['-c', `core.hooksPath=${devNull}`, ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'worktree-lease-'))); roots.push(root)
  git(root, 'init', '--initial-branch=main'); await writeFile(join(root, 'file.txt'), 'base\n'); git(root, 'add', '.')
  git(root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base')
  const binding: ProjectWorkspaceBinding = { realm: 'r', projectId: 'p', repository: 'org/repo', revision: git(root, 'rev-parse', 'HEAD'), workspaceRoot: root }
  return { root, binding, seam: new GitWorktreeLease([binding]), request: { realm: 'r', taskId: 'task', project: { projectId: 'p', repository: 'org/repo', revision: binding.revision } } }
}

it('isolates concurrent tasks, reopens its lease after restart and collects clean trees', async () => {
  const f = await fixture()
  const [a, duplicate, b] = await Promise.all([f.seam.acquire(f.request), f.seam.acquire(f.request), f.seam.acquire({ ...f.request, taskId: 'second' })])
  expect(a).toEqual(duplicate); expect(a.path).not.toBe(b.path)
  expect(await readFile(join(a.path, 'file.txt'), 'utf8')).toBe('base\n')
  expect(await new GitWorktreeLease([f.binding]).acquire(f.request)).toEqual(a)
  expect(await f.seam.release(a)).toEqual({ status: 'removed', path: a.path })
  expect(await f.seam.release(a)).toEqual({ status: 'removed', path: a.path })
  expect(git(f.root, 'worktree', 'list', '--porcelain')).not.toContain(a.path)
  expect(git(f.root, 'worktree', 'list', '--porcelain')).toContain(b.path)
  expect(git(f.root, 'branch', '--list', a.branch)).toContain(a.branch)
})
it('retains uncommitted output and never touches the shared checkout', async () => {
  const f = await fixture(), lease = await f.seam.acquire(f.request)
  await writeFile(join(lease.path, 'file.txt'), 'generated\n')
  expect(await f.seam.release(lease)).toMatchObject({ status: 'retained', reason: 'uncommitted-changes' })
  expect(await readFile(join(f.root, 'file.txt'), 'utf8')).toBe('base\n')
  expect(await readFile(join(lease.path, 'file.txt'), 'utf8')).toBe('generated\n')
})
it('refuses cross-realm projects, tampered receipts and symlink lease directories', async () => {
  const f = await fixture()
  await expect(f.seam.acquire({ ...f.request, realm: 'other' })).rejects.toThrow('not authorized')
  const lease = await f.seam.acquire(f.request)
  await expect(f.seam.release({ ...lease, taskId: 'other' })).rejects.toThrow('mismatch')
  const g = await fixture(); await symlink(f.root, join(g.root, '.lumo-worktrees'))
  await expect(g.seam.acquire(g.request)).rejects.toThrow('symlink')
})
it('requires a stable project for the wire isolation flag', () => {
  const request = { childId: 'task', realm: 'r', prompt: [], descriptor: {}, parent: { sessionId: 'parent', delegationDepth: 0 }, callbackUrl: 'http://localhost/callback', isolation: 'worktree' }
  expect(() => assertStartChildRequest(request)).toThrow('authorized project')
  expect(() => assertStartChildRequest({ ...request, isolation: 'shell' })).toThrow()
})

it('does not claim GC succeeded when its manifest is missing but output remains', async () => {
  const f = await fixture(), lease = await f.seam.acquire(f.request)
  await rm(join(f.root, '.lumo-worktrees', lease.id + '.json'))
  await expect(f.seam.release(lease)).rejects.toThrow('without its durable lease')
  expect(await readFile(join(lease.path, 'file.txt'), 'utf8')).toBe('base\n')
})
it('releases through canonical deployment roots', async () => {
  const f = await fixture(), alias = f.root + '-alias'
  await symlink(f.root, alias); roots.push(alias)
  const seam = new GitWorktreeLease([{ ...f.binding, workspaceRoot: alias }])
  const lease = await seam.acquire(f.request)
  expect(await seam.release(lease)).toMatchObject({ status: 'removed' })
})
