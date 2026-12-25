import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

// Evidence, release builds, the package store and upstream are never cleanup targets.
const targets = new Map([
  ['vite', 'node_modules/.vite'],
  ['tsbuildinfo', 'tsconfig.tsbuildinfo'],
  ['rust-incremental', 'desktop/target/debug/incremental'],
])

function inspect(platform, id, path, deletable) {
  const base = realpathSync(platform)
  const device = lstatSync(base).dev
  const entries = []
  const summary = { id, path, deletable, files: 0, bytes: 0, skipped: 0 }

  function visit(file, stat) {
    if (stat.dev !== device || stat.isSymbolicLink() || !(stat.isDirectory() || stat.isFile())) {
      summary.skipped++
      return
    }
    if (stat.isDirectory()) {
      for (const name of readdirSync(file).sort()) {
        const child = join(file, name)
        visit(child, lstatSync(child))
      }
    } else {
      summary.files++
      summary.bytes += stat.size
      if (stat.nlink > 1) summary.deletable = false
    }
    if (deletable) entries.push({ file, directory: stat.isDirectory(), ino: stat.ino, size: stat.size, modified: stat.ctimeMs })
  }

  // lstat each ancestor before descending, including workspace node_modules and target.
  let file = base
  for (const name of path.split('/')) {
    file = join(file, name)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) return { summary, entries }
    if (stat.isSymbolicLink() || stat.dev !== device) {
      summary.skipped++
      summary.deletable = false
      return { summary, entries }
    }
    if (file === join(base, path)) {
      if (deletable && (id === 'tsbuildinfo' ? !stat.isFile() : !stat.isDirectory())) summary.deletable = false
      else visit(file, stat)
    }
  }
  if (summary.skipped) summary.deletable = false
  return { summary, entries }
}

export function cacheInventory(platform) {
  return [...targets, ['build-evidence', '.build']].map(([id, path]) => {
    try { return inspect(platform, id, path, targets.has(id)).summary }
    catch { return { id, path, deletable: false, error: '无法完整读取，跳过此目录' } }
  })
}

export function cleanCache(platform, id, confirm) {
  const path = targets.get(id)
  if (!path) throw Error('清理范围仅限 vite、tsbuildinfo 或 rust-incremental')
  const { summary, entries } = inspect(platform, id, path, true)
  if (!summary.deletable) throw Error('拒绝清理，缓存包含链接、跨设备路径或异常文件')
  if (!entries.length && !confirm) return { ...summary, action: 'absent' }
  const token = createHash('sha256').update(JSON.stringify(entries)).digest('hex').slice(0, 20)
  if (!confirm) return { ...summary, action: 'preview', token }
  if (!entries.length || token !== confirm) throw Error('清理指纹不匹配或缓存已变化，请重新预览')
  // Delete exactly the reviewed entries, never recurse over a changed directory.
  for (const entry of entries) {
    const stat = lstatSync(entry.file)
    if (realpathSync(entry.file) !== entry.file || entry.ino !== stat.ino || stat.isSymbolicLink()
      || stat.isDirectory() !== entry.directory || (!entry.directory && (stat.nlink !== 1 || stat.ctimeMs !== entry.modified))) {
      throw Error('缓存已变化，已停止清理')
    }
    if (entry.directory) rmdirSync(entry.file)
    else unlinkSync(entry.file)
  }
  return { ...summary, action: 'cleaned' }
}
