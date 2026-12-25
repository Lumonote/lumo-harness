import { closeSync, cpSync, existsSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash, randomUUID } from 'node:crypto'
import type { SkillHubConfig } from './skillhub.ts'
import { atomicJson, bundleDigest, readSkillLock, skillEntryState, skillRootKey } from './skillhub-lock.ts'

interface Journal {
  schema: 1
  root: string
  work: string
  hadRoot: boolean
  installFile: string
  receipt: string | null
  phase: 'prepared' | 'activated'
  ownerPid?: number
}

export const lifecycleDirectory = (root: string): string => join(dirname(skillRootKey(root)), `.${basename(root)}.skillhub-state`)
const journalFile = (root: string): string => join(lifecycleDirectory(root), 'journal.json')
const activeRoots = new Set<string>()
const operations = new Map<string, Promise<unknown>>()
const heldOperations = new Set<string>()
class SkillOperationBusy extends TypeError {
  constructor() { super('SkillHub operation is already running in another worker') }
}

function ownerAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('invalid SkillHub operation owner')
  try { process.kill(pid, 0); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

function rootFingerprint(config: SkillHubConfig): string {
  const hash = createHash('sha256')
  hash.update(existsSync(config.root) ? bundleDigest(config.root, readdirSync(config.root)) : 'root-absent')
  hash.update(existsSync(config.installFile) ? readFileSync(config.installFile) : 'receipt-absent')
  return hash.digest('hex')
}

function acquireOperation(root: string): () => void {
  const key = skillRootKey(root)
  if (heldOperations.has(key)) throw new SkillOperationBusy()
  const directory = lifecycleDirectory(root)
  const claims = join(directory, 'claims')
  mkdirSync(claims, { recursive: true, mode: 0o700 })
  // Claims have immutable, never-reused names. A stale-owner cleanup can only
  // remove that dead owner's claim, never a newer lease at the same filename.
  const name = `${process.pid}-${randomUUID()}`
  const claim = join(claims, name)
  mkdirSync(claim, { mode: 0o700 })
  const file = join(directory, 'operation.json')
  let ownsFile = false
  try {
    for (const other of readdirSync(claims)) {
      if (other === name) continue
      const match = /^(\d+)-[a-f0-9-]{36}$/.exec(other)
      if (!match) throw new Error('invalid SkillHub operation claim')
      if (ownerAlive(Number(match[1]))) throw new SkillOperationBusy()
      rmSync(join(claims, other), { recursive: true, force: true })
    }
    // Retain the legacy lease while operating so an older worker cannot join
    // a transaction. Its stale removal is now serialized by unique claims.
    if (existsSync(file)) {
      const lease = JSON.parse(readFileSync(file, 'utf8')) as { pid: number }
      if (ownerAlive(lease.pid)) throw new SkillOperationBusy()
      rmSync(file, { force: true })
    }
    // Publish a complete compatibility lease atomically; a killed writer must
    // not leave an empty owner file that prevents later recovery.
    const prepared = join(claim, 'owner.json')
    const fd = openSync(prepared, 'wx', 0o600)
    try { writeFileSync(fd, JSON.stringify({ pid: process.pid, claim: name })); fsyncSync(fd) } finally { closeSync(fd) }
    linkSync(prepared, file)
    ownsFile = true
    heldOperations.add(key)
  } catch (error) {
    if (ownsFile) rmSync(file, { force: true })
    rmSync(claim, { recursive: true, force: true })
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new SkillOperationBusy()
    throw error
  }
  let released = false
  return () => {
    if (released) return
    released = true
    // Keep the immutable claim until the compatibility lease is removed.
    rmSync(file, { force: true })
    heldOperations.delete(key)
    rmSync(claim, { recursive: true, force: true })
  }
}

/** Shared by synchronous local-governance publication and asynchronous CLI transactions. */
export function beginSkillRootMutation(root: string): () => void {
  const release = acquireOperation(root)
  try { recoverSkillTransaction(root); return release } catch (error) { release(); throw error }
}

export function skillTransactionPending(root: string): boolean {
  try { return (JSON.parse(readFileSync(journalFile(root), 'utf8')) as Journal).phase === 'prepared' } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export async function serializeSkillOperation<T>(root: string, operation: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(root), { recursive: true })
  const key = skillRootKey(root)
  const previous = operations.get(key)
  const pending = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
    const release = acquireOperation(root)
    try { return await operation() } finally { release() }
  })
  operations.set(key, pending)
  try { return await pending } finally { if (operations.get(key) === pending) operations.delete(key) }
}

function restore(journal: Journal): void {
  const backup = join(journal.work, 'backup')
  if (existsSync(backup)) {
    rmSync(journal.root, { recursive: true, force: true })
    renameSync(backup, journal.root)
  } else if (!journal.hadRoot) rmSync(journal.root, { recursive: true, force: true })
  if (journal.receipt === null) rmSync(journal.installFile, { force: true })
  else {
    mkdirSync(dirname(journal.installFile), { recursive: true })
    const temporary = `${journal.installFile}.recover`
    writeFileSync(temporary, journal.receipt, { mode: 0o600 })
    renameSync(temporary, journal.installFile)
  }
}

/** An uncommitted swap is rolled back before a newly started provider serves any skill. */
export function recoverSkillTransaction(root: string): void {
  const key = skillRootKey(root)
  if (activeRoots.has(key) || !existsSync(journalFile(root))) return
  if (heldOperations.has(key)) { recoverLocked(root); return }
  let release: () => void
  try { release = acquireOperation(root) } catch (error) {
    if (error instanceof SkillOperationBusy) return // readers remain closed while the journal is pending
    throw error
  }
  try { recoverLocked(root) } finally { release() }
}

function recoverLocked(root: string): void {
  // Another process may have completed recovery before we acquired the lease.
  if (!existsSync(journalFile(root))) return
  const journal = JSON.parse(readFileSync(journalFile(root), 'utf8')) as Journal
  const workParent = join(lifecycleDirectory(root), 'transactions')
  if (journal.schema !== 1 || skillRootKey(journal.root) !== skillRootKey(root) || dirname(journal.work) !== workParent
    || !basename(journal.work).startsWith('transaction-') || !['prepared', 'activated'].includes(journal.phase)) throw new Error('invalid SkillHub recovery journal')
  if (journal.ownerPid !== undefined && journal.ownerPid !== process.pid) {
    try { process.kill(journal.ownerPid, 0); return } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw new Error('SkillHub transaction owner cannot be checked')
    }
  }
  if (journal.phase === 'prepared') restore(journal)
  rmSync(journalFile(root), { force: true })
  rmSync(journal.work, { recursive: true, force: true })
}

export interface SkillStage { work: string; root: string; installFile: string; baseFingerprint: string }

export function createSkillStage(config: SkillHubConfig): SkillStage {
  recoverSkillTransaction(config.root)
  if (existsSync(journalFile(config.root))) throw new Error('SkillHub activation is in progress')
  const baseFingerprint = rootFingerprint(config)
  const parent = join(lifecycleDirectory(config.root), 'transactions')
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const work = mkdtempSync(join(parent, 'transaction-'))
  const root = join(work, 'root')
  mkdirSync(root, { recursive: true })
  try {
    if (existsSync(config.root)) {
      // Reject symlink/device-file bundles before copying anything into a transaction.
      bundleDigest(config.root, readdirSync(config.root).filter(name => name !== '.lumo-skillhub-lock.json'))
      cpSync(config.root, root, { recursive: true, preserveTimestamps: true })
    }
    const installFile = join(work, 'installs.json')
    if (existsSync(config.installFile)) {
      const receipt = JSON.parse(readFileSync(config.installFile, 'utf8')) as Record<string, unknown>
      const files = receipt['files'] as Record<string, string[]> | undefined
      if (files) receipt['files'] = Object.fromEntries(Object.entries(files).map(([key, paths]) => [key, paths.map(path => join(root, relative(skillRootKey(config.root), path)))]))
      atomicJson(installFile, receipt)
    }
    return { work, root, installFile, baseFingerprint }
  } catch (error) { rmSync(work, { recursive: true, force: true }); throw error }
}

export function discardSkillStage(stage: SkillStage): void {
  // Preserve backup evidence if a failed restore left a recovery journal behind.
  if (existsSync(join(dirname(dirname(stage.work)), 'journal.json'))) return
  rmSync(stage.work, { recursive: true, force: true })
}

export async function commitSkillStage(config: SkillHubConfig, stage: SkillStage): Promise<void> {
  if (!config.runtime) throw new Error('SkillHub runtime unavailable')
  if (existsSync(journalFile(config.root))) throw new Error('SkillHub activation is in progress')
  if (rootFingerprint(config) !== stage.baseFingerprint) throw new TypeError('SkillHub live root changed during staging; retry the operation')
  const relativeReceipt = relative(resolve(config.root), resolve(config.installFile))
  if (relativeReceipt === '' || (!relativeReceipt.startsWith('..') && !relativeReceipt.startsWith('/'))) throw new Error('SkillHub receipt must be outside the live skill root')
  const lock = readSkillLock(stage.root)
  const expected = Object.values(lock.entries).filter(entry => skillEntryState(stage.root, lock, entry) === 'installed')
    .flatMap(entry => entry.files)
  const receipt = JSON.parse(readFileSync(stage.installFile, 'utf8')) as Record<string, unknown>
  const files = receipt['files'] as Record<string, string[]> | undefined
  if (files) receipt['files'] = Object.fromEntries(Object.entries(files).map(([key, paths]) => [key, paths.map(path => join(skillRootKey(config.root), relative(skillRootKey(stage.root), path)))]))
  const journal: Journal = {
    schema: 1, root: skillRootKey(config.root), work: stage.work, hadRoot: existsSync(config.root), installFile: config.installFile,
    receipt: existsSync(config.installFile) ? readFileSync(config.installFile, 'utf8') : null, phase: 'prepared', ownerPid: process.pid,
  }
  const activeKey = skillRootKey(config.root)
  activeRoots.add(activeKey)
  try {
    atomicJson(journalFile(config.root), journal)
    if (journal.hadRoot) renameSync(config.root, join(stage.work, 'backup'))
    renameSync(stage.root, config.root)
    atomicJson(config.installFile, receipt)
    let loaded = await config.runtime.refresh()
    const complete = (): boolean => expected.every(file => loaded.some(item => relative(skillRootKey(config.root), item.path).replaceAll('\\', '/') === file))
    for (let attempt = 0; !complete() && attempt < 8; attempt += 1) { await delay(250); loaded = await config.runtime.refresh() }
    if (!complete()) throw new Error('SkillHub runtime rejected activation')
    const names = new Map<string, string>()
    for (const skill of loaded) {
      if (names.has(skill.name) && names.get(skill.name) !== skill.path) throw new Error(`SkillHub command conflicts with an installed skill: ${skill.name}`)
      names.set(skill.name, skill.path)
    }
    atomicJson(journalFile(config.root), { ...journal, phase: 'activated' })
    rmSync(journalFile(config.root), { force: true })
    // The durable activation decision is final; cleanup failure must not undo it.
    try { discardSkillStage(stage) } catch { /* recover activated journals/orphan work on maintenance */ }
  } catch (error) {
    restore(journal)
    rmSync(journalFile(config.root), { force: true })
    discardSkillStage(stage)
    await config.runtime.refresh().catch(() => {})
    throw error
  } finally { activeRoots.delete(activeKey) }
}
