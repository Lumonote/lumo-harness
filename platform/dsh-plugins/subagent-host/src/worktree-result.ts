import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { WorktreeLease, WorktreeResult } from '../../../shared/seam-contracts/worktree-lease.ts'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
export function worktreeResultDigest(result: Omit<WorktreeResult, 'digest'>): string {
  return hash(JSON.stringify([result.version, result.lease, result.head, result.dirty, result.captured_at, result.files, result.omitted, result.attribution]))
}
export function validateWorktreeResult(value: WorktreeResult, lease?: WorktreeLease): WorktreeResult {
  if (!value || value.version !== 1 || value.attribution !== 'execution-worktree' || !/^[a-f0-9]{40}$/u.test(value.head)
    || !Array.isArray(value.files) || value.files.length > 64 || !Array.isArray(value.omitted) || typeof value.dirty !== 'boolean'
    || !Number.isFinite(value.captured_at) || lease && JSON.stringify(value.lease) !== JSON.stringify(lease)
    || value.files.some(row => !safePath(row.file) || hash(row.before) !== row.before_sha256 || hash(row.after) !== row.after_sha256)
    || value.digest !== worktreeResultDigest(value)) throw new Error('Worktree result integrity mismatch')
  return value
}
const safePath = (path: string) => !!path && path.length <= 1024 && !path.includes('\\') && !path.startsWith('/') && path.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.git' && part !== '.lumo-worktrees')
type Git = (args: string[], maxBuffer?: number) => Promise<Buffer>

/** Snapshot after the execution has stopped, before any clean worktree GC.
 * Files exceeding the review envelope remain on disk and are explicitly listed. */
export async function captureWorktreeResult(lease: WorktreeLease, git: Git): Promise<WorktreeResult> {
  const at = async (args: string[], maxBuffer?: number) => git(['-C', lease.path, ...args], maxBuffer)
  if ((await at(['symbolic-ref', '--short', 'HEAD'])).toString('utf8').trim() !== lease.branch) throw new Error('Worktree branch changed; attribution requires recovery')
  const head = (await at(['rev-parse', '--verify', 'HEAD'])).toString('ascii').trim()
  const status = await at(['status', '--porcelain', '--untracked-files=all', '-z'], 2_000_000)
  const tracked = (await at(['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', lease.revision, '--'], 2_000_000)).toString('utf8').split('\0')
  const untracked = (await at(['ls-files', '--others', '--exclude-standard', '-z'], 2_000_000)).toString('utf8').split('\0')
  const result: Omit<WorktreeResult, 'digest'> = { version: 1, lease, head, dirty: status.length > 0, captured_at: Date.now(), files: [], omitted: [], attribution: 'execution-worktree' }
  let total = 0
  for (const file of [...new Set([...tracked, ...untracked].filter(Boolean))].sort()) {
    try {
      if (!safePath(file)) throw new Error('不支持的路径')
      if (result.files.length >= 64) throw new Error('超过 64 个文件限制')
      const tree = (await git(['ls-tree', '-z', lease.revision, '--', file])).toString('utf8')
      let before = ''
      if (tree) {
        if (!/^100(?:644|755) blob [a-f0-9]{40}\t/u.test(tree) || tree.split('\t')[1] !== file + '\0') throw new Error('基线不是普通文件')
        const size = Number((await git(['cat-file', '-s', `${lease.revision}:${file}`])).toString('ascii').trim())
        if (!Number.isSafeInteger(size) || size > 128_000) throw new Error('基线文件超过 128 KB')
        before = new TextDecoder('utf8', { fatal: true }).decode(await git(['cat-file', 'blob', `${lease.revision}:${file}`], 128_001))
      }
      let after = '', cursor = lease.path, missing = false
      const segments = file.split('/')
      for (let i = 0; i < segments.length; i++) {
        cursor = join(cursor, segments[i]!)
        const stat = await lstat(cursor).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error })
        if (!stat) { missing = true; break }
        if (stat.isSymbolicLink() || (i < segments.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.size > 128_000)) throw new Error('文件类型或大小不支持审阅')
      }
      if (!missing) after = new TextDecoder('utf8', { fatal: true }).decode(await readFile(cursor))
      if (Buffer.byteLength(after) > 128_000) throw new Error('文件超过 128 KB')
      if (before.includes('\0') || after.includes('\0')) throw new Error('二进制文件需要单独审阅')
      if (before === after) { result.omitted.push({ file, reason: '内容未变化（可能为文件权限或空文件变更），需核对 Git 元数据' }); continue }
      const bytes = Buffer.byteLength(before) + Buffer.byteLength(after)
      if (total + bytes > 2_000_000) throw new Error('超过 2 MB 审阅上限')
      total += bytes
      result.files.push({ file, before, after, before_sha256: hash(before), after_sha256: hash(after) })
    } catch (error) { result.omitted.push({ file, reason: error instanceof Error ? error.message : '文件读取失败' }) }
  }
  // A moving workspace is not a stable review version. Do not GC or label it complete.
  if ((await at(['rev-parse', '--verify', 'HEAD'])).toString('ascii').trim() !== head || !(await at(['status', '--porcelain', '--untracked-files=all', '-z'], 2_000_000)).equals(status)) throw new Error('Worktree changed while capturing results')
  return { ...result, digest: worktreeResultDigest(result) }
}
