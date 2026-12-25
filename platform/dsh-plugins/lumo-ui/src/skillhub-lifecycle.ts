import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join, relative } from 'node:path'
import { downloadSkill, isInstallId, type SkillHubConfig, type SkillHubInstalls } from './skillhub.ts'
import { scanSkillDirectory } from './skillhub-runtime.ts'
import { approveSkillEntry, atomicJson, bundleDigest, lockPath, readSkillLock, skillEntryState, skillRootKey, type SkillLockEntry } from './skillhub-lock.ts'
import { commitSkillStage, createSkillStage, discardSkillStage, lifecycleDirectory, recoverSkillTransaction, serializeSkillOperation, skillTransactionPending, type SkillStage } from './skillhub-transaction.ts'

export interface SkillDependency { kind: 'role' | 'pack' | 'agent'; id: string; label: string }

export interface SkillLifecycleItem {
  kind: 'skill' | 'pack'
  id: string
  version: string
  approvedDigest: string
  installedDigest: string | null
  state: 'installed' | 'drifted' | 'revoked' | 'missing'
  commands: string[]
  provenance: 'skillhub-cli-unverified'
}

export interface SkillUpgradePreview {
  planId: string
  id: string
  baseDigest: string
  targetDigest: string
  version: string
  commands: string[]
  previousCommands: string[]
  dependencies: SkillDependency[]
  expiresAt: string
  provenance: 'skillhub-cli-unverified'
}

interface UpgradePlan extends SkillUpgradePreview {
  owner: string
  baseState: string
  targetState: string
  stage: SkillStage
}

export interface SkillUpgradeApproval { planId: string; expectedDigest: string; baseDigest: string }

function lockedSkill(config: SkillHubConfig, id: string, kind: 'skill' | 'pack' = 'skill'): SkillLockEntry {
  if (!isInstallId(id)) throw new TypeError('invalid SkillHub id')
  const entry = readSkillLock(config.root).entries[`${kind}:${id}`]
  if (!entry) throw new TypeError('SkillHub item has no approved installation')
  return entry
}

function stateDigest(config: SkillHubConfig): string {
  const lock = readSkillLock(config.root)
  const hash = createHash('sha256').update(JSON.stringify(lock))
  hash.update(bundleDigest(config.root, readdirSync(config.root).filter(name => name !== '.lumo-skillhub-lock.json')))
  if (existsSync(config.installFile)) hash.update(readFileSync(config.installFile))
  return hash.digest('hex')
}

async function dependencies(config: SkillHubConfig, entry: SkillLockEntry): Promise<SkillDependency[]> {
  const packReferences: SkillDependency[] = Object.values(readSkillLock(config.root).entries)
    .filter(pack => entry.kind === 'skill' && pack.kind === 'pack' && pack.files.some(file => entry.files.includes(file)))
    .map(pack => ({ kind: 'pack', id: pack.id, label: pack.id }))
  let names = entry.skillNames
  if (names === undefined) {
    // Older locks stored slash commands only. Reconstruct names from the exact
    // approved bytes rather than silently treating missing names as no users.
    if (bundleDigest(config.root, entry.directories) !== entry.digest) throw new TypeError('SkillHub legacy dependency names require the approved bundle contents')
    names = (await scanSkillDirectory(config.root))
      .filter(skill => entry.files.includes(relative(skillRootKey(config.root), skill.path).replaceAll('\\', '/')))
      .map(skill => skill.name)
    if (!names.length) throw new TypeError('SkillHub dependency names could not be verified')
    if (bundleDigest(config.root, entry.directories) !== entry.digest) throw new TypeError('SkillHub bundle changed during dependency verification')
  }
  const references = await config.resolveSkillDependencies?.(entry.id, [...new Set([...entry.commands, ...names])]) ?? []
  return [...packReferences, ...references].sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`))
}

export async function listSkillLifecycle(config: SkillHubConfig): Promise<SkillLifecycleItem[]> {
  recoverSkillTransaction(config.root)
  if (skillTransactionPending(config.root)) throw new Error('SkillHub activation is in progress')
  const lock = readSkillLock(config.root)
  return Object.values(lock.entries).map(entry => {
    let installedDigest: string | null = null
    try { installedDigest = bundleDigest(config.root, entry.directories) } catch { /* missing/unsafe bundle */ }
    return {
      kind: entry.kind, id: entry.id, version: entry.version, approvedDigest: entry.digest,
      installedDigest, state: skillEntryState(config.root, lock, entry), commands: entry.commands,
      provenance: entry.provenance,
    }
  })
}

/** Preview downloads through the configured CLI into a detached sibling root. */
export async function previewSkillUpgrade(config: SkillHubConfig, id: string, owner: string): Promise<SkillUpgradePreview> {
  return serializeSkillOperation(config.root, async () => {
    recoverSkillTransaction(config.root)
    const entry = lockedSkill(config, id)
    const baseState = stateDigest(config)
    const impact = await dependencies(config, entry)
    const stage = createSkillStage(config)
    try {
      const stageConfig = { ...config, root: stage.root, installFile: stage.installFile }
      const lock = readSkillLock(stage.root)
      const others = Object.values(lock.entries).filter(item => item.kind === 'skill' && item.id !== id)
      if (others.some(item => item.directories.some(directory => entry.directories.includes(directory)))) throw new Error('cannot upgrade skills sharing a bundle directory')
      const beforeFiles = new Set((await scanSkillDirectory(stage.root)).map(skill => relative(skillRootKey(stage.root), skill.path)))
      const collateral = (): string => bundleDigest(stage.root, readdirSync(stage.root).filter(name => name !== '.lumo-skillhub-lock.json' && !entry.directories.includes(name)))
      const unchangedBundles = collateral()
      for (const directory of entry.directories) rmSync(join(stage.root, directory), { recursive: true, force: true })
      await downloadSkill(stageConfig, id)
      if (collateral() !== unchangedBundles) throw new Error('SkillHub download modified another bundle or local publication')
      const loaded = (await scanSkillDirectory(stage.root)).filter(skill => !others.some(item => item.files.includes(relative(skillRootKey(stage.root), skill.path))))
        .filter(skill => !Object.values(lock.entries).some(item => item.kind === 'pack' && item.files.includes(relative(skillRootKey(stage.root), skill.path)) && !entry.files.includes(relative(skillRootKey(stage.root), skill.path))))
        .filter(skill => entry.files.includes(relative(skillRootKey(stage.root), skill.path)) || !beforeFiles.has(relative(skillRootKey(stage.root), skill.path)))
      if (!loaded.length) throw new Error('SkillHub download has no loadable skill')
      const target = approveSkillEntry(stage.root, 'skill', id, loaded.map(skill => skill.path), loaded.filter(skill => skill.userInvocable).map(skill => skill.name), loaded.map(skill => skill.name))
      if (JSON.stringify(target.files) !== JSON.stringify(entry.files)) throw new Error('SkillHub upgrade changed bundle layout; dependent references require an explicit migration')
      const receipt = JSON.parse(readFileSync(stage.installFile, 'utf8')) as SkillHubInstalls
      receipt.commands = { ...receipt.commands, [`skill:${id}`]: target.commands }
      receipt.files = { ...receipt.files, [`skill:${id}`]: loaded.map(skill => skill.path) }
      atomicJson(stage.installFile, receipt)
      for (const other of others) {
        if (skillEntryState(stage.root, readSkillLock(stage.root), other) !== 'installed') throw new Error('SkillHub download modified another installed bundle')
      }
      // Expert entries point at the same relative files; approving an upgrade also reviews their changed dependency bytes.
      for (const pack of Object.values(lock.entries).filter(item => item.kind === 'pack' && item.files.some(file => entry.files.includes(file)))) {
        const names = (await scanSkillDirectory(stage.root)).filter(skill => pack.files.includes(relative(skillRootKey(stage.root), skill.path).replaceAll('\\', '/'))).map(skill => skill.name)
        approveSkillEntry(stage.root, 'pack', pack.id, pack.files.map(file => join(stage.root, file)), pack.commands, names)
      }
      const preview: SkillUpgradePreview = {
        planId: randomUUID(), id, baseDigest: entry.digest, targetDigest: target.digest, version: target.version,
        commands: target.commands, previousCommands: entry.commands, dependencies: impact,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), provenance: 'skillhub-cli-unverified',
      }
      const directory = join(lifecycleDirectory(config.root), 'plans')
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      atomicJson(join(directory, `${preview.planId}.json`), { ...preview, owner, baseState, targetState: stateDigest(stageConfig), stage } satisfies UpgradePlan)
      return preview
    } catch (error) { discardSkillStage(stage); throw error }
  })
}

export async function applySkillUpgrade(config: SkillHubConfig, approval: SkillUpgradeApproval, owner: string): Promise<SkillLifecycleItem[]> {
  return serializeSkillOperation(config.root, async () => {
    recoverSkillTransaction(config.root)
    if (!/^[a-f0-9-]{36}$/.test(approval.planId)) throw new TypeError('invalid SkillHub upgrade plan')
    const planFile = join(lifecycleDirectory(config.root), 'plans', `${approval.planId}.json`)
    if (!existsSync(planFile)) throw new TypeError('SkillHub upgrade plan unavailable')
    const plan = JSON.parse(readFileSync(planFile, 'utf8')) as UpgradePlan
    if (plan.owner !== owner) throw new TypeError('SkillHub upgrade plan owner mismatch')
    if (dirname(plan.stage.work) !== join(lifecycleDirectory(config.root), 'transactions') || plan.stage.root !== join(plan.stage.work, 'root') || plan.stage.installFile !== join(plan.stage.work, 'installs.json')) throw new TypeError('invalid SkillHub stage')
    if (Date.parse(plan.expiresAt) <= Date.now()) { discardSkillStage(plan.stage); rmSync(planFile); throw new TypeError('SkillHub upgrade plan expired') }
    const entry = lockedSkill(config, plan.id)
    if (approval.baseDigest !== plan.baseDigest || entry.digest !== plan.baseDigest || approval.expectedDigest !== plan.targetDigest || stateDigest(config) !== plan.baseState) throw new TypeError('stale SkillHub approval or digest mismatch; preview again')
    if (JSON.stringify(await dependencies(config, entry)) !== JSON.stringify(plan.dependencies)) throw new TypeError('SkillHub dependencies changed; preview again')
    const target = readSkillLock(plan.stage.root).entries[`skill:${plan.id}`]
    if (!target || target.digest !== plan.targetDigest || bundleDigest(plan.stage.root, target.directories) !== plan.targetDigest
      || stateDigest({ ...config, root: plan.stage.root, installFile: plan.stage.installFile }) !== plan.targetState) throw new TypeError('staged SkillHub digest mismatch')
    const currentLock = readSkillLock(config.root)
    if (currentLock.revoked[`skill:${plan.id}`]?.includes(plan.targetDigest)) throw new TypeError('SkillHub target version revoked')
    try { await commitSkillStage(config, plan.stage) } finally { rmSync(planFile, { force: true }) }
    return listSkillLifecycle(config)
  })
}

export async function uninstallSkill(config: SkillHubConfig, id: string, expectedDigest: string, kind: 'skill' | 'pack' = 'skill'): Promise<SkillLifecycleItem[]> {
  return serializeSkillOperation(config.root, async () => {
    recoverSkillTransaction(config.root)
    const entry = lockedSkill(config, id, kind)
    if (entry.digest !== expectedDigest) throw new TypeError('stale SkillHub uninstall digest')
    const references = await dependencies(config, entry)
    if (references.length) throw new TypeError(`SkillHub is still referenced by: ${references.map(item => item.label).join(', ')}`)
    const stage = createSkillStage(config)
    try {
      const lock = readSkillLock(stage.root)
      delete lock.entries[`${kind}:${id}`]
      for (const directory of entry.directories) {
        if (!Object.values(lock.entries).some(item => item.directories.includes(directory))) rmSync(join(stage.root, directory), { recursive: true, force: true })
      }
      atomicJson(lockPath(stage.root), lock)
      const receipt = JSON.parse(readFileSync(stage.installFile, 'utf8')) as SkillHubInstalls
      receipt[kind === 'skill' ? 'skills' : 'packs'] = receipt[kind === 'skill' ? 'skills' : 'packs'].filter(value => value !== id)
      delete receipt.commands?.[`${kind}:${id}`]; delete receipt.files?.[`${kind}:${id}`]
      atomicJson(stage.installFile, receipt)
      await commitSkillStage(config, stage)
      return listSkillLifecycle(config)
    } catch (error) { discardSkillStage(stage); throw error }
  })
}

export async function revokeSkillVersion(config: SkillHubConfig, id: string, digest: string, kind: 'skill' | 'pack' = 'skill'): Promise<SkillLifecycleItem[]> {
  return serializeSkillOperation(config.root, async () => {
    recoverSkillTransaction(config.root)
    const entry = lockedSkill(config, id, kind)
    if (entry.digest !== digest) throw new TypeError('stale SkillHub revoke digest')
    const lock = readSkillLock(config.root)
    const key = `${kind}:${id}`
    lock.revoked[key] = [...new Set([...(lock.revoked[key] ?? []), digest])]
    atomicJson(lockPath(config.root), lock)
    await config.runtime?.refresh()
    return listSkillLifecycle(config)
  })
}
