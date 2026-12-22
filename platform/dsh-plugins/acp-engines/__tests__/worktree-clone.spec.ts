import { execFileSync } from 'node:child_process'
import { constants } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { cloneWorktree } from '../src/worktree-clone.ts'
import { darwinCloner } from '../src/worktree-clone-darwin.ts'

// Linux runners may lack reflinks. Simulate just Node's primitive there.
// macOS bypasses copyFile and exercises Apple's real fclonefileat.
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, copyFile: async (src: string, dst: string, flags: number) => {
    expect(flags).toBe(constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE)
    await fs.copyFile(src, dst, constants.COPYFILE_EXCL)
  } }
})

it.skipIf(!['darwin', 'linux'].includes(process.platform))('validates staged blobs before registering a locked worktree and preserves checkout ownership', async ({ skip }) => {
  if (process.platform === 'darwin' && process.env.LUMO_REQUIRE_DARWIN_COW !== '1' && !await darwinCloner().catch(() => undefined)) {
    skip('Apple developer tools are unavailable')
  }
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lumo-blob-')))
  const git = async (cwd: string, args: string[], allowed = [0]) => {
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
    try { return { code: 0, stdout: execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }) } }
    catch (error) {
      const code = (error as { status: number }).status
      if (allowed.includes(code)) return { code, stdout: '' }
      throw error
    }
  }
  try {
    await git(root, ['init', '-b', 'main'])
    await mkdir(join(root, 'nested'))
    const source = join(root, 'nested', 'asset.bin'), payload = Buffer.alloc(8 * 1024 * 1024, 'z')
    await writeFile(source, payload)
    await git(root, ['add', '.'])
    await git(root, ['-c', 'user.email=test@example.invalid', '-c', 'user.name=Fixture', 'commit', '-m', 'Initial'])
    const baseCommit = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim()
    const repo = { root, branch: 'main', commonDir: join(root, '.git'), baseCommit }
    await mkdir(join(repo.commonDir, '.metadata'))
    const target = { runId: 'trial', taskId: 'task', path: join(repo.commonDir, 'tree'), branch: 'codex/trial', baseCommit }
    await writeFile(source, Buffer.alloc(payload.length, 'x'))
    expect(await cloneWorktree(repo, target, git)).toBe(false)
    expect((await git(root, ['worktree', 'list'])).stdout).not.toContain(target.path)
    expect((await readdir(repo.commonDir)).filter(name => name.startsWith('.clone-'))).toEqual([])
    await writeFile(source, payload)
    const cloned = await cloneWorktree(repo, target, git)
    if (!cloned && process.platform === 'darwin' && process.env.LUMO_REQUIRE_DARWIN_COW !== '1') skip('macOS volume or permissions do not permit forced cloning')
    expect(cloned).toBe(true)
    expect((await git(target.path, ['status', '--porcelain'])).stdout).toBe('')
    expect((await git(root, ['worktree', 'list'])).stdout).not.toContain('locked')
    await writeFile(join(target.path, 'nested', 'asset.bin'), 'new content')
    expect((await readFile(source)).equals(payload)).toBe(true)
    const interrupted = { ...target, taskId: 'conflict', path: join(repo.commonDir, 'conflict'), branch: 'codex/conflict' }
    await expect(cloneWorktree(repo, interrupted, async (cwd, args, allowed) => {
      const outcome = await git(cwd, args, allowed)
      if (args[0] === 'worktree' && args[1] === 'add') {
        await writeFile(join(interrupted.path, 'nested'), 'keep existing content')
      }
      return outcome
    })).rejects.toThrow()
    expect(await readFile(join(interrupted.path, 'nested'), 'utf8')).toBe('keep existing content')
    expect(await readFile(join(repo.commonDir, '.metadata', 'conflict.incomplete'), 'utf8')).toBe(baseCommit)
    expect((await readdir(repo.commonDir)).filter(name => name.startsWith('.clone-'))).toEqual([])
    expect((await git(root, ['worktree', 'list'])).stdout).not.toContain('locked')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
