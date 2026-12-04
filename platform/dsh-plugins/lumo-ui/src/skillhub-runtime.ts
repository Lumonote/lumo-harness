import { Context } from '@deepseek-ai/cordis'
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem'
import type { SkillCandidate, SkillProvider, SkillProviderObservation } from '@deepseek-ai/dsh-skill'
import { skillPathAuthorization } from './skillhub-lock.ts'
import { recoverSkillTransaction, skillTransactionPending } from './skillhub-transaction.ts'

export interface InstalledSkill {
  name: string
  path: string
  userInvocable: boolean
}

export interface SkillHubRuntime {
  refresh(): Promise<InstalledSkill[]>
}

export interface SkillHubRuntimeOptions {
  /** Separate persisted local-governance authority; directory names are never sufficient. */
  authorizeLocalSkill?: ((path: string) => string | undefined) | undefined
}

/** Detached scan: staging roots are never registered in the live skill registry. */
export async function scanSkillDirectory(root: string): Promise<InstalledSkill[]> {
  const ctx = new Context()
  const provider = new FileSystemSkillProvider(ctx, { signal: new AbortController().signal, invalidate() {} }, {
    providerName: 'lumo-skillhub-stage', includeDefaultRoots: false, customSkillDirs: [root], watch: false,
  })
  try { return await loadedSkills(provider) } finally { await provider.dispose(); await ctx.fiber.dispose() }
}

async function loadedSkills(provider: SkillProvider): Promise<InstalledSkill[]> {
  const observation = await provider.list({})
  const candidates: readonly SkillCandidate[] = Array.isArray(observation) ? observation : (observation as SkillProviderObservation).candidates
  const loaded: InstalledSkill[] = []
  for (const candidate of candidates) {
    const skill = await provider.get(candidate, {})
    if (skill?.path !== undefined) loaded.push({ name: skill.name, path: skill.path, userInvocable: skill.invocation.userInvocable })
  }
  return loaded
}

/** A desktop-owned root, visible to existing sessions and rediscovered after restart. */
export function registerSkillHubRuntime(ctx: Context, root: string, options: SkillHubRuntimeOptions = {}): SkillHubRuntime {
  recoverSkillTransaction(root)
  const authorize = (path: string): string | undefined => skillPathAuthorization(root, path) ?? options.authorizeLocalSkill?.(path)
  let provider!: FileSystemSkillProvider
  let guarded!: SkillProvider
  let invalidate = () => {}
  ctx.skills.registerProvider(control => {
    invalidate = control.invalidate
    provider = new FileSystemSkillProvider(ctx, control, {
      providerName: 'lumo-skillhub',
      includeDefaultRoots: false,
      customSkillDirs: [root],
      watch: false,
    })
    guarded = {
      name: provider.name,
      async list(options) {
        recoverSkillTransaction(root)
        if (skillTransactionPending(root)) return { candidates: [], complete: false }
        const observation = await provider.list(options)
        const candidates = Array.isArray(observation) ? observation : (observation as SkillProviderObservation).candidates
        // A lock/revocation can change independently of the filesystem watcher.
        return { candidates: candidates.filter(candidate => candidate.path !== undefined && authorize(candidate.path) !== undefined), complete: false }
      },
      async get(candidate, options) {
        recoverSkillTransaction(root)
        if (skillTransactionPending(root)) return undefined
        if (!candidate.path) return undefined
        const authorization = authorize(candidate.path)
        if (!authorization) return undefined
        const skill = await provider.get(candidate, options)
        return !skillTransactionPending(root) && skill?.path && authorize(skill.path) === authorization ? skill : undefined
      },
    }
    return guarded
  })
  ctx.effect(function* () {
    yield async () => { await provider.dispose() }
  }, 'lumo-skillhub: filesystem provider')
  return {
    async refresh() {
      // Invalidate synchronously: the next prompt must see the installation,
      // even when Chokidar has not delivered its debounced notification yet.
      invalidate()
      recoverSkillTransaction(root)
      // Validate activation without publishing candidates to task consumers until journal commit.
      const loaded = await loadedSkills(provider)
      return loaded.filter(skill => authorize(skill.path) !== undefined)
    },
  }
}
