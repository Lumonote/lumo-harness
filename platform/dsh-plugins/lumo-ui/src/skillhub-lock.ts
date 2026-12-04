import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

export interface SkillLockEntry {
  kind: 'skill' | 'pack'
  id: string
  version: string
  digest: string
  files: string[]
  directories: string[]
  commands: string[]
  /** All loadable names, including skills without a user slash command. */
  skillNames?: string[]
  provenance: 'skillhub-cli-unverified'
}

export interface SkillLock {
  schema: 1
  entries: Record<string, SkillLockEntry>
  revoked: Record<string, string[]>
}

export const lockPath = (root: string): string => join(root, '.lumo-skillhub-lock.json')

export function atomicJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp-${randomUUID()}`
  const fd = openSync(temporary, 'wx', 0o600)
  try { writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`); fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(temporary, file)
  if (process.platform !== 'win32') {
    const directory = openSync(dirname(file), 'r')
    try { fsyncSync(directory) } finally { closeSync(directory) }
  }
}

export function readSkillLock(root: string): SkillLock {
  if (!existsSync(lockPath(root))) return { schema: 1, entries: {}, revoked: {} }
  const lock = JSON.parse(readFileSync(lockPath(root), 'utf8')) as SkillLock
  if (lock.schema !== 1 || !lock.entries || !lock.revoked) throw new Error('invalid SkillHub lock')
  for (const [key, item] of Object.entries(lock.entries)) {
    if (!item || key !== `${item.kind}:${item.id}` || !['skill', 'pack'].includes(item.kind)
      || !/^sha256:[a-f0-9]{64}$/.test(item.digest) || item.version !== item.digest
      || !Array.isArray(item.files) || !item.files.length || !item.files.every(safeRelative)
      || !Array.isArray(item.directories) || !item.directories.length || !item.directories.every(safeRelative)
      || !Array.isArray(item.commands) || !item.commands.every(value => typeof value === 'string')
      || (item.skillNames !== undefined && (!Array.isArray(item.skillNames) || !item.skillNames.every(value => typeof value === 'string' && value.length > 0)))) throw new Error('invalid SkillHub lock entry')
  }
  return lock
}

function safeRelative(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && !isAbsolute(value) && !value.includes('\\')
    && value.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

/** A bundle identity includes all resource bytes, filenames and executable bits, never device paths. */
export function bundleDigest(root: string, directories: readonly string[]): string {
  const hash = createHash('sha256').update('lumo-skill-bundle-v1\0')
  let files = 0; let bytes = 0
  const visit = (name: string): void => {
    if (!safeRelative(name)) throw new Error('unsafe skill bundle path')
    const path = join(root, name)
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) throw new Error('skill bundle symlinks are not allowed')
    if (stat.isDirectory()) {
      hash.update(`directory\0${name}\0`)
      for (const child of readdirSync(path).sort()) visit(`${name}/${child}`)
    } else if (stat.isFile()) {
      files += 1; bytes += stat.size
      if (files > 20_000 || bytes > 256 * 1024 * 1024) throw new Error('skill bundle exceeds verification limits')
      hash.update(`file\0${name}\0${stat.mode & 0o111}\0${stat.size}\0`).update(readFileSync(path))
    } else throw new Error('unsupported skill bundle file')
  }
  const sorted = [...new Set(directories)].sort()
  for (const directory of sorted.filter(value => !sorted.some(parent => value.startsWith(`${parent}/`)))) visit(directory)
  return `sha256:${hash.digest('hex')}`
}

export function relativeSkillPath(root: string, path: string): string {
  const value = relative(realpathSync(root), realpathSync(path)).replaceAll('\\', '/')
  if (!safeRelative(value) || dirname(value) === '.') throw new Error('skill must be in a bundle directory under the SkillHub root')
  return value
}

export function approveSkillEntry(root: string, kind: 'skill' | 'pack', id: string, paths: string[], commands: string[], skillNames?: string[]): SkillLockEntry {
  const lock = readSkillLock(root)
  const files = [...new Set(paths.map(path => relativeSkillPath(root, path)))].sort()
  const directories = [...new Set(files.map(file => file.split('/')[0]!))].sort()
  const digest = bundleDigest(root, directories)
  const key = `${kind}:${id}`
  if (lock.revoked[key]?.includes(digest)) throw new Error(`SkillHub version revoked: ${id} ${digest}`)
  const entry: SkillLockEntry = { kind, id, version: digest, digest, files, directories, commands, ...(skillNames === undefined ? {} : { skillNames: [...new Set(skillNames)].sort() }), provenance: 'skillhub-cli-unverified' }
  lock.entries[key] = entry
  atomicJson(lockPath(root), lock)
  return entry
}

export function skillEntryState(root: string, lock: SkillLock, entry: SkillLockEntry): 'installed' | 'drifted' | 'revoked' | 'missing' {
  if (lock.revoked[`${entry.kind}:${entry.id}`]?.includes(entry.digest)) return 'revoked'
  if (entry.files.some(path => !existsSync(join(root, path)))) return 'missing'
  if (entry.kind === 'pack') {
    for (const child of Object.values(lock.entries).filter(item => item.kind === 'skill' && item.files.some(file => entry.files.includes(file)))) {
      const state = skillEntryState(root, lock, child)
      if (state !== 'installed') return state
    }
  }
  try { return bundleDigest(root, entry.directories) === entry.digest ? 'installed' : 'drifted' } catch { return 'drifted' }
}

/** Called again by get(), including when the public registry cached its candidate list. */
export function skillPathAuthorization(root: string, path: string): string | undefined {
  try {
    const file = relativeSkillPath(root, path)
    const lock = readSkillLock(root)
    const entries = Object.values(lock.entries)
    const owner = entries.find(entry => entry.kind === 'skill' && entry.files.includes(file))
      ?? entries.find(entry => entry.kind === 'pack' && entry.files.includes(file))
    if (!owner || skillEntryState(root, lock, owner) !== 'installed') return undefined
    return `${owner.kind}:${owner.id}:${owner.digest}`
  } catch { return undefined }
}

export const skillPathAuthorized = (root: string, path: string): boolean => skillPathAuthorization(root, path) !== undefined

export function skillRootKey(root: string): string {
  let current = resolve(root)
  const suffix: string[] = []
  while (!existsSync(current) && dirname(current) !== current) { suffix.unshift(basename(current)); current = dirname(current) }
  return join(realpathSync(current), ...suffix)
}
