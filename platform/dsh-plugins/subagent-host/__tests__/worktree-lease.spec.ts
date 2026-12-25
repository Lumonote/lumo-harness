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

it.each(['native', 'acp'] as const)('keeps %s whole-run results discoverable after clean GC and process restart', async engine => {
  const f = await fixture(), lease = await f.seam.acquire({ ...f.request, origin: { sessionId: 'task', parentSessionId: 'parent', engine, modelId: engine === 'acp' ? 'adapter-managed' : 'model', providerId: 'provider', ...(engine === 'acp' ? { adapterId: 'cli' } : {}) } })
  await writeFile(join(lease.path, 'file.txt'), 'committed output\n')
  git(lease.path, 'add', 'file.txt'); git(lease.path, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'output')
  const head = git(lease.path, 'rev-parse', 'HEAD')
  await f.seam.release(lease)
  const restored = new GitWorktreeLease([f.binding]), results = await restored.results('r', 'parent', 'p')
  expect(results).toHaveLength(1)
  expect(results[0]).toMatchObject({ head, dirty: false, attribution: 'execution-worktree', lease: { origin: { engine } }, files: [{ file: 'file.txt', before: 'base\n', after: 'committed output\n' }] })
  expect(await restored.results('other', 'parent')).toEqual([])
  expect(await restored.results('r', 'parent', 'wrong')).toEqual([])
  expect(await restored.results('r', 'unrelated')).toEqual([])
  await expect(restored.acquire(f.request)).rejects.toThrow('finalized')
})

it('captures dirty untracked files while omitting symlinks and detecting tampered result records', async () => {
  const f = await fixture(), lease = await f.seam.acquire(f.request)
  await writeFile(join(lease.path, 'new.txt'), 'new output')
  await symlink(join(f.root, 'file.txt'), join(lease.path, 'unsafe.txt'))
  await f.seam.release(lease)
  const result = (await f.seam.results('r', 'task'))[0]!
  expect(result).toMatchObject({ dirty: true, files: [{ file: 'new.txt', before: '', after: 'new output' }], omitted: [{ file: 'unsafe.txt' }] })
  const record = join(f.root, '.lumo-worktrees', lease.id + '.result.json')
  await writeFile(record, JSON.stringify({ ...result, head: 'b'.repeat(40) }))
  await expect(f.seam.results('r', 'task')).rejects.toThrow('integrity')
})
