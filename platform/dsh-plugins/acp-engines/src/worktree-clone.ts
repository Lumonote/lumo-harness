import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { darwinCloner } from './worktree-clone-darwin.ts'
import type { ProjectRepository, ProjectWorktree } from './project-worktrees.ts'

type Git = (cwd: string, args: string[], allowed?: number[]) => Promise<{ stdout: string; code: number }>
const maxFiles = 2048
const minBytes = 8 * 1024 * 1024
type Blob = { name: string; hash: string; size: number; executable: boolean }

async function nodeClone(source: string, target: string, blobs: Blob[]) {
  const created = new Set<string>()
  for (const blob of blobs) {
    const src = join(source, blob.name), dst = join(target, blob.name)
    const info = await lstat(src)
    if (!info.isFile() || info.size !== blob.size || await realpath(src) !== src) throw new Error('克隆源已变化')
    let dir = target
    for (const part of blob.name.split('/').slice(0, -1)) {
      dir = join(dir, part)
      if (!created.has(dir)) {
        await mkdir(dir, { mode: 0o700 })
        created.add(dir)
      }
    }
    if (await realpath(dir) !== dir) throw new Error('工作目录已被替换，请核对现场')
    await copyFile(src, dst, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE)
    await chmod(dst, blob.executable ? 0o700 : 0o600)
  }
}

// Only use the current checkout as a source for large, plain blobs. Verify
// the *copies* against immutable Git object IDs before registering any ref.
// No recursive checkout copy, ignored files, hard links or shared template.
async function stage(repo: ProjectRepository, temp: string, git: Git) {
  const config = await git(repo.root, ['config','--get-regexp', '^core[.](sparsecheckout|hookspath|attributesfile|eol|sharedrepository)$'], [0,1])
  if (config.code !== 1) return
  // "input" converts only at check-in. Neither input nor false rewrites
  // checkout bytes. A configured checkout transform always goes through Git.
  const autocrlf = await git(repo.root, ['config', '--get', 'core.autocrlf'], [0, 1])
  if (autocrlf.code === 0 && !/^(input|false)$/iu.test(autocrlf.stdout.trim())) return
  if (process.platform === 'darwin' && (process.umask() & 0o022) !== 0o022) return
  for (const file of ['hooks/post-checkout', 'info/attributes', 'info/sparse-checkout']) {
    try { await lstat(join(repo.commonDir, file)); return } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
    }
  }
  const raw = (await git(repo.root, ['ls-tree', '-r', '-z', '-l', repo.baseCommit])).stdout
  const entries = raw.split('\0').filter(Boolean)
  if (!entries.length || entries.length > maxFiles) return
  const blobs: Blob[] = []
  for (const entry of entries) {
    const m = /^(100644|100755) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?) +(\d+)\t([^\x00-\x1f\\\uFFFD]+)$/u.exec(entry)
    if (!m || m[4]!.split('/').some(p => !p || ['.','..','.git','.gitattributes'].includes(p.toLowerCase()))) return
    blobs.push({name: m[4]!, hash: m[2]!, size: Number(m[3]), executable: m[1] === '100755'})
  }
  if (blobs.reduce((total, item) => total + item.size, 0) < minBytes) return
  if ((await git(repo.root, ['check-attr', '-a', '--', ...blobs.map(blob => blob.name)])).stdout) return
  // Node's forced FICLONE reports ENOSYS on Darwin. The native path has
  // the same fail-closed contract and never calls a copying fallback.
  const clone = process.platform === 'darwin' ? await darwinCloner() : nodeClone
  await clone(repo.root, temp, blobs)
  for (const blob of blobs) {
    const dst = join(temp, blob.name)
    const digest = createHash(blob.hash.length === 40 ? 'sha1' : 'sha256').update('blob ' + blob.size + '\0')
    for await (const chunk of createReadStream(dst)) digest.update(chunk)
    if (digest.digest('hex') !== blob.hash) return
  }
  return { blobs, clone }
}

export const incompleteClone = (workspace: ProjectWorktree) => join(dirname(workspace.path), '.metadata', workspace.taskId + '.incomplete')

/** Preparation failures before registration may safely fall back. Once Git
 * has registered a worktree, preserve the checkout on any ambiguous failure. */
export async function cloneWorktree(repo: ProjectRepository, target: ProjectWorktree, git: Git): Promise<boolean> {
  if (target.baseCommit !== repo.baseCommit || !['linux','darwin'].includes(process.platform)) return false
  const parent = dirname(target.path)
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(target.taskId) || await realpath(parent) !== parent) {
    throw new Error('工作树克隆目录无效')
  }
  const temp = await mkdtemp(join(parent, '.clone-'))
  const initial = await lstat(temp)
  try {
    if (!initial.isDirectory() || await realpath(temp) !== temp) throw new Error('克隆暂存目录已被替换')
    const staged = await stage(repo, temp, git).catch(() => undefined)
    if (!staged) return false
    // Never treat a failed or interrupted --no-checkout as a reusable task
    // workspace, even after a process restart or a feature-flag change.
    const marker = incompleteClone(target)
    if (await realpath(dirname(marker)) !== dirname(marker)) throw new Error('工作树创建记录路径无效')
    await writeFile(marker, target.baseCommit, { flag: 'wx', mode: 0o600 })
    await git(repo.root, ['worktree','add','--no-checkout','--lock','-b',target.branch,'--',target.path,target.baseCommit])
    try {
      await staged.clone(temp, target.path, staged.blobs)
      await git(target.path, ['read-tree','HEAD'])
      await git(target.path, ['update-index','--refresh'])
      if ((await git(target.path, ['status','--porcelain=v1','--untracked-files=all'])).stdout) throw new Error('克隆工作区与提交不匹配，请核对现场')
    } finally { await git(repo.root, ['worktree','unlock','--',target.path]) }
    await unlink(marker)
    return true
  } finally {
    const current = await lstat(temp)
    if (current.ino !== initial.ino || current.dev !== initial.dev || !current.isDirectory() || await realpath(temp) !== temp) {
      throw new Error('克隆暂存目录已被替换，已停止清理')
    }
    await rm(temp, { recursive:true, force:true })
  }
}
