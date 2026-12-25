import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { afterEach, describe, expect, it } from 'vitest'
import { buildCatalog, installItem, refreshCatalog, type SkillHubConfig } from '../src/skillhub.ts'
import { registerSkillHubRuntime } from '../src/skillhub-runtime.ts'
import { applySkillUpgrade, listSkillLifecycle, previewSkillUpgrade, revokeSkillVersion, uninstallSkill } from '../src/skillhub-lifecycle.ts'
import { RoleRoomStore } from '../../acp-engines/src/role-room-store.ts'
import { atomicJson, lockPath, readSkillLock } from '../src/skillhub-lock.ts'
import { createSkillStage, lifecycleDirectory } from '../src/skillhub-transaction.ts'
import { handleSkillHubRoute } from '../src/skillhub-routes.ts'
import { LocalAssetStore } from '../src/local-assets.ts'

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'skill-lifecycle-'))
  roots.push(directory)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SkillRegistry)
  const root = join(directory, 'skills')
  const localAssets = new LocalAssetStore(join(directory, 'local-assets.json'), root)
  let runtime!: ReturnType<typeof registerSkillHubRuntime>
  await ctx.inject(['skills'], owner => { runtime = registerSkillHubRuntime(owner, root, { authorizeLocalSkill: path => localAssets.runtimeSkillAuthorization(path) }) })
  const config: SkillHubConfig = {
    root, catalogFile: join(directory, 'catalog.json'), installFile: join(directory, 'installs.json'),
    snapshotFile: join(directory, 'snapshot.json'), apiBase: 'https://invalid.test',
    command: join(directory, 'cli.mjs'), runtime,
  }
  writeFileSync(config.catalogFile, JSON.stringify({ source: 'skillhub', skills: [{ id: 'writer', name: 'Writer' }], packs: [{ id: 'expert', name: 'Expert', skillSlugs: ['writer'] }], plugins: [] }))
  const publish = (body: string) => writeFileSync(config.command, `
    import {mkdirSync,writeFileSync} from 'node:fs'; import {join} from 'node:path';
    const [,slug,,root]=process.argv.slice(2); const dir=join(root,slug); mkdirSync(join(dir,'scripts'),{recursive:true});
    writeFileSync(join(dir,'SKILL.md'),'---\\nname: writer\\ndescription: Writes\\n---\\nStable prompt');
    writeFileSync(join(dir,'scripts','run.txt'),${JSON.stringify(body)});
  `)
  publish('version one')
  return { config, ctx, publish, localAssets }
}

describe('SkillHub approved bundle lifecycle', () => {
  it('protects all persisted skill names, including model-only skills and legacy locks', async () => {
    const { config, ctx } = await fixture()
    writeFileSync(config.command, `
      import {mkdirSync,writeFileSync} from 'node:fs'; import {join} from 'node:path';
      const [,slug,,root]=process.argv.slice(2); mkdirSync(join(root,slug),{recursive:true});
      writeFileSync(join(root,slug,'SKILL.md'),'---\\nname: model-review\\ndescription: Review\\nuser-invocable: false\\n---\\nModel review instructions');
    `)
    await installItem(config, 'skill', 'writer')
    expect((await ctx.skills.get('model-review'))?.invocation.userInvocable).toBe(false)
    const identity = { realm: 'local', userId: 'alice', projectId: 'project', roles: ['admin'] }
    const storeFile = join(config.root, '..', 'rooms.json')
    new RoleRoomStore(storeFile).saveAgent({ id: 'expert', name: 'Model reviewer', engineId: 'codex', instruction: 'Review', skills: ['model-review'] }, identity)
    const persisted = new RoleRoomStore(storeFile)
    config.resolveSkillDependencies = async (id, names) => persisted.skillDependencies(id, names, identity)
    const item = (await listSkillLifecycle(config))[0]!
    expect(item.commands).toEqual([]) // No slash command is invented for a model-only skill.
    for (const legacy of [false, true]) {
      if (legacy) {
        const lock = readSkillLock(config.root)
        delete (lock.entries['skill:writer'] as unknown as Record<string, unknown>)['skillNames']
        atomicJson(lockPath(config.root), lock)
      }
      let status = 0
      await handleSkillHubRoute({ method: 'POST', url: '/lumo/api/skillhub/uninstall' } as never, {} as never, '/lumo/api/skillhub/uninstall', {
        config: { deploymentMode: 'local', skillhubRoot: config.root, skillhubInstallFile: config.installFile }, identity,
        skillhubRuntime: config.runtime, isRealmAdmin: () => true,
        readJson: async () => ({ id: 'writer', expectedDigest: item.approvedDigest }),
        writeJson: (_response, code) => { status = code }, resolveSkillDependencies: config.resolveSkillDependencies,
      })
      expect(status).toBe(409)
      const preview = await previewSkillUpgrade(config, 'writer', 'owner')
      expect(preview.dependencies).toEqual(persisted.skillDependencies('writer', ['model-review'], identity))
      expect(await ctx.skills.get('model-review')).toBeDefined()
    }
  })

  it('hashes complete bundles identically across devices and rejects resource drift on cached get', async () => {
    const a = await fixture(); const b = await fixture()
    await installItem(a.config, 'skill', 'writer'); await installItem(b.config, 'skill', 'writer')
    const [left] = await listSkillLifecycle(a.config); const [right] = await listSkillLifecycle(b.config)
    expect(left?.approvedDigest).toEqual(right?.approvedDigest)
    expect(left?.version).toBe(left?.approvedDigest)
    expect(await a.ctx.skills.get('writer')).toBeDefined()
    writeFileSync(join(a.config.root, 'writer/scripts/run.txt'), 'changed executable resource')
    expect(await a.ctx.skills.get('writer')).toBeUndefined()
    expect((await listSkillLifecycle(a.config))[0]?.state).toBe('drifted')
  })

  it('previews outside the live runtime, rejects stale approval, and applies reviewed bytes', async () => {
    const { config, ctx, publish } = await fixture()
    await installItem(config, 'skill', 'writer')
    publish('version two')
    const plan = await previewSkillUpgrade(config, 'writer', 'owner')
    expect(plan.targetDigest).not.toBe(plan.baseDigest)
    expect(readFileSync(join(config.root, 'writer/scripts/run.txt'), 'utf8')).toBe('version one')
    expect((await ctx.skills.snapshot()).skills.map(item => item.name)).toEqual(['writer'])
    await expect(applySkillUpgrade(config, { planId: plan.planId, expectedDigest: plan.targetDigest, baseDigest: 'sha256:bad' }, 'owner')).rejects.toThrow(/stale|digest/i)
    await expect(applySkillUpgrade(config, { planId: plan.planId, expectedDigest: plan.targetDigest, baseDigest: plan.baseDigest }, 'other')).rejects.toThrow(/owner/i)
    await applySkillUpgrade(config, { planId: plan.planId, expectedDigest: plan.targetDigest, baseDigest: plan.baseDigest }, 'owner')
    expect(readFileSync(join(config.root, 'writer/scripts/run.txt'), 'utf8')).toBe('version two')
    expect(await ctx.skills.get('writer')).toBeDefined()
  })

  it('blocks uninstall with actual dependencies and revokes cached runtime definitions', async () => {
    const { config, ctx } = await fixture()
    await installItem(config, 'skill', 'writer')
    const item = (await listSkillLifecycle(config))[0]!
    config.resolveSkillDependencies = async () => [{ kind: 'role', id: 'room/author', label: 'Author' }]
    await expect(uninstallSkill(config, 'writer', item.approvedDigest)).rejects.toThrow(/Author/)
    expect(await ctx.skills.get('writer')).toBeDefined()
    await revokeSkillVersion(config, 'writer', item.approvedDigest)
    expect(await ctx.skills.get('writer')).toBeUndefined()
    await expect(installItem(config, 'skill', 'writer')).rejects.toThrow(/revoked|撤销/)
  })

  it('protects constituent skills used by an installed expert pack', async () => {
    const { config } = await fixture()
    await installItem(config, 'pack', 'expert')
    const item = (await listSkillLifecycle(config)).find(value => value.id === 'writer')!
    await expect(uninstallSkill(config, 'writer', item.approvedDigest)).rejects.toThrow(/expert/)
  })

  it('rolls files and receipts back when the live runtime rejects activation', async () => {
    const { config, publish } = await fixture()
    await installItem(config, 'skill', 'writer')
    const receipt = readFileSync(config.installFile, 'utf8')
    publish('version two')
    const plan = await previewSkillUpgrade(config, 'writer', 'owner')
    const actual = config.runtime!
    let first = true
    config.runtime = { refresh: async () => { if (first) { first = false; throw new Error('activation failed') }; return actual.refresh() } }
    await expect(applySkillUpgrade(config, { planId: plan.planId, expectedDigest: plan.targetDigest, baseDigest: plan.baseDigest }, 'owner')).rejects.toThrow('activation failed')
    expect(readFileSync(config.installFile, 'utf8')).toBe(receipt)
    expect(readFileSync(join(config.root, 'writer/scripts/run.txt'), 'utf8')).toBe('version one')
    expect((await actual.refresh()).map(item => item.name)).toEqual(['writer'])
  })

  it('recovers an interrupted directory swap before the provider serves a new task', async () => {
    const { config, ctx } = await fixture()
    await installItem(config, 'skill', 'writer')
    const receipt = readFileSync(config.installFile, 'utf8')
    const stage = createSkillStage(config)
    atomicJson(join(lifecycleDirectory(config.root), 'journal.json'), {
      schema: 1, root: config.root, work: stage.work, hadRoot: true, installFile: config.installFile, receipt, phase: 'prepared',
    })
    renameSync(config.root, join(stage.work, 'backup'))
    renameSync(stage.root, config.root)
    writeFileSync(join(config.root, 'writer/scripts/run.txt'), 'interrupted replacement')
    writeFileSync(config.installFile, '{}')
    expect(await ctx.skills.get('writer')).toBeDefined()
    expect(readFileSync(config.installFile, 'utf8')).toBe(receipt)
    expect(readFileSync(join(config.root, 'writer/scripts/run.txt'), 'utf8')).toBe('version one')
    expect(existsSync(stage.work)).toBe(false)
  })

  it('rejects a target digest mismatch and blocks symlink resources', async () => {
    const { config, ctx } = await fixture()
    await expect(installItem(config, 'skill', 'writer', `sha256:${'0'.repeat(64)}`)).rejects.toThrow(/requested lock/)
    expect((await ctx.skills.snapshot()).skills).toHaveLength(0)
    await installItem(config, 'skill', 'writer')
    symlinkSync(config.catalogFile, join(config.root, 'writer/scripts/external'))
    expect(await ctx.skills.get('writer')).toBeUndefined()
    await expect(previewSkillUpgrade(config, 'writer', 'owner')).rejects.toThrow(/symlink/)
  })

  it('rechecks persisted dependency changes and staged resources at approval time', async () => {
    const { config, publish } = await fixture()
    await installItem(config, 'skill', 'writer')
    publish('version two')
    const plan = await previewSkillUpgrade(config, 'writer', 'owner')
    config.resolveSkillDependencies = async () => [{ kind: 'role', id: 'new-role', label: 'New role' }]
    const approval = { planId: plan.planId, expectedDigest: plan.targetDigest, baseDigest: plan.baseDigest }
    await expect(applySkillUpgrade(config, approval, 'owner')).rejects.toThrow(/dependencies changed/)
    config.resolveSkillDependencies = async () => []
    const saved = JSON.parse(readFileSync(join(lifecycleDirectory(config.root), 'plans', `${plan.planId}.json`), 'utf8'))
    writeFileSync(join(saved.stage.root, 'writer/scripts/run.txt'), 'tampered after preview')
    await expect(applySkillUpgrade(config, approval, 'owner')).rejects.toThrow(/staged.*digest/)
    expect(readFileSync(join(config.root, 'writer/scripts/run.txt'), 'utf8')).toBe('version one')
  })

  it('removes expert entries before their constituents and preserves revocation across uninstall', async () => {
    const { config, ctx } = await fixture()
    await installItem(config, 'pack', 'expert')
    const pack = (await listSkillLifecycle(config)).find(item => item.kind === 'pack')!
    await uninstallSkill(config, 'expert', pack.approvedDigest, 'pack')
    const skill = (await listSkillLifecycle(config))[0]!
    expect(await ctx.skills.get('writer')).toBeDefined()
    await revokeSkillVersion(config, 'writer', skill.approvedDigest)
    await uninstallSkill(config, 'writer', skill.approvedDigest)
    expect((await ctx.skills.snapshot()).skills).toHaveLength(0)
    await expect(installItem(config, 'skill', 'writer')).rejects.toThrow(/revoked/)
  })

  it('enforces HTTP administrator scope and trusted dependency availability', async () => {
    const { config } = await fixture()
    const request = { method: 'POST', url: '/lumo/api/skillhub/preview-upgrade' }
    const call = async (roles: string[], dependenciesAvailable: boolean) => {
      let status = 0
      await handleSkillHubRoute(request as never, {} as never, request.url, {
        config: { deploymentMode: 'cluster', skillhubRoot: config.root, skillhubInstallFile: config.installFile },
        identity: { realm: 'r', userId: 'u', roles }, skillhubRuntime: config.runtime,
        isRealmAdmin: identity => identity.roles.includes('admin'),
        readJson: async () => ({ id: 'writer' }), writeJson: (_res, value) => { status = value },
        ...(dependenciesAvailable ? { resolveSkillDependencies: async () => [] } : {}),
      })
      return status
    }
    expect(await call(['operator'], true)).toBe(403)
    expect(await call(['admin'], false)).toBe(503)
  })

  it('does not expose a new version to tasks until activation is committed', async () => {
    const { config, ctx, publish } = await fixture()
    await installItem(config, 'skill', 'writer')
    publish('version two')
    const plan = await previewSkillUpgrade(config, 'writer', 'owner')
    const real = config.runtime!
    let tasksChecked = false
    config.runtime = { refresh: async () => {
      expect(await ctx.skills.get('writer')).toBeUndefined()
      tasksChecked = true
      return real.refresh()
    } }
    await applySkillUpgrade(config, { planId: plan.planId, expectedDigest: plan.targetDigest, baseDigest: plan.baseDigest }, 'owner')
    expect(tasksChecked).toBe(true)
    expect(await ctx.skills.get('writer')).toBeDefined()
  })

  it('rechecks the base after revocation and never revives a withdrawn approval plan', async () => {
    const { config, ctx, publish } = await fixture()
    await installItem(config, 'skill', 'writer')
    publish('version two')
    const plan = await previewSkillUpgrade(config, 'writer', 'owner')
    await revokeSkillVersion(config, 'writer', plan.baseDigest)
    await expect(applySkillUpgrade(config, { planId: plan.planId, expectedDigest: plan.targetDigest, baseDigest: plan.baseDigest }, 'owner')).rejects.toThrow(/stale/)
    expect(await ctx.skills.get('writer')).toBeUndefined()
  })

  it('removes revoked constituent packs from both cached and live catalog installation state', async () => {
    const { config, ctx } = await fixture()
    await installItem(config, 'pack', 'expert')
    const skill = (await listSkillLifecycle(config)).find(item => item.kind === 'skill')!
    expect(await ctx.skills.get('expert')).toBeDefined()
    await revokeSkillVersion(config, 'writer', skill.approvedDigest)
    expect(buildCatalog(config).installed.packs).toEqual([])
    expect(await ctx.skills.get('expert')).toBeUndefined()
    config.fetch = async () => new Response(JSON.stringify({ skills: [{ slug: 'writer', name: 'Writer' }], categories: [], items: [], skillSets: [] }))
    const refreshed = await refreshCatalog(config)
    expect(refreshed.source).toBe('skillhub')
    expect(refreshed.installed.skills).toEqual([])
    expect(refreshed.installed.packs).toEqual([])
  })

  it('exercises the upgrade HTTP path using only the authenticated identity as plan owner', async () => {
    const { config, publish } = await fixture()
    await installItem(config, 'skill', 'writer')
    publish('version two')
    const call = async (action: string, body: Record<string, unknown>, userId: string) => {
      let status = 0; let output: any
      await handleSkillHubRoute({ method: 'POST', url: `/lumo/api/skillhub/${action}` } as never, {} as never, `/lumo/api/skillhub/${action}`, {
        config: { deploymentMode: 'local', skillhubRoot: config.root, skillhubInstallFile: config.installFile, skillhubCommand: config.command },
        identity: { realm: 'r', userId, projectId: 'p', roles: ['operator'] }, skillhubRuntime: config.runtime,
        isRealmAdmin: () => false, readJson: async () => body,
        writeJson: (_res, code, value) => { status = code; output = value }, resolveSkillDependencies: async () => [],
      })
      return { status, output }
    }
    const preview = await call('preview-upgrade', { id: 'writer', owner: 'attacker' }, 'owner')
    expect(preview.status).toBe(200)
    const approval = { planId: preview.output.planId, baseDigest: preview.output.baseDigest, expectedDigest: preview.output.targetDigest }
    expect((await call('apply-upgrade', { ...approval, owner: 'owner' }, 'attacker')).status).toBe(409)
    const applied = await call('apply-upgrade', approval, 'owner')
    expect(applied.status).toBe(200)
    expect(applied.output.items[0].approvedDigest).toBe(approval.expectedDigest)
  })

  it('keeps persisted local publications usable through publish, update, version and delete', async () => {
    const { config, ctx, localAssets, publish } = await fixture()
    const identity = { realm: 'local', userId: 'owner', roles: ['admin'] }
    const published = localAssets.createSkill(identity, { name: 'Local writer', content: 'Original local instructions' })
    const command = `local-${published.id}`
    expect((await ctx.skills.get(command))?.content).toContain('Original local instructions')
    localAssets.updateSkill(identity, published.id, { description: 'Updated local description' })
    expect((await ctx.skills.get(command))?.description).toBe('Updated local description')
    localAssets.createSkillVersion(identity, published.id, { version: '2.0', content: 'Published second version' })
    expect((await ctx.skills.get(command))?.content).toContain('Published second version')
    await installItem(config, 'skill', 'writer')
    publish('version two')
    const preview = await previewSkillUpgrade(config, 'writer', 'owner')
    await applySkillUpgrade(config, { planId: preview.planId, expectedDigest: preview.targetDigest, baseDigest: preview.baseDigest }, 'owner')
    expect((await ctx.skills.get(command))?.content).toContain('Published second version')
    const invented = join(config.root, 'lumo-local-00000000-0000-0000-0000-000000000000')
    mkdirSync(invented)
    writeFileSync(join(invented, 'SKILL.md'), '---\nname: fake-local\ndescription: Not published\n---\nForged')
    expect(await ctx.skills.get('fake-local')).toBeUndefined()
    localAssets.deleteSkill(identity, published.id)
    expect(await ctx.skills.get(command)).toBeUndefined()
  })

  it('rejects stale previews after a local publication and protects local writes during activation', async () => {
    const { config, ctx, localAssets, publish } = await fixture()
    const identity = { realm: 'local', userId: 'owner', roles: ['admin'] }
    const local = localAssets.createSkill(identity, { name: 'Local writer', content: 'First local version' })
    await installItem(config, 'skill', 'writer')
    publish('version two')
    const stale = await previewSkillUpgrade(config, 'writer', 'owner')
    localAssets.updateSkill(identity, local.id, { content: 'Changed after preview' })
    await expect(applySkillUpgrade(config, { planId: stale.planId, expectedDigest: stale.targetDigest, baseDigest: stale.baseDigest }, 'owner')).rejects.toThrow(/stale/)
    const plan = await previewSkillUpgrade(config, 'writer', 'owner')
    const actual = config.runtime!
    config.runtime = { refresh: async () => {
      expect(() => localAssets.updateSkill(identity, local.id, { content: 'Concurrent publication' })).toThrow(/正在安装/)
      return actual.refresh()
    } }
    await applySkillUpgrade(config, { planId: plan.planId, expectedDigest: plan.targetDigest, baseDigest: plan.baseDigest }, 'owner')
    expect((await ctx.skills.get(`local-${local.id}`))?.content).toContain('Changed after preview')
  })
})
