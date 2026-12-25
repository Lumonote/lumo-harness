import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import { installItem, loadCatalog, searchCatalog, type SkillHubConfig, type SkillHubKind } from './skillhub.ts'
import type { SkillHubRuntime } from './skillhub-runtime.ts'
import type { RequestIdentity } from './identity.ts'
import { applySkillUpgrade, listSkillLifecycle, previewSkillUpgrade, revokeSkillVersion, uninstallSkill, type SkillDependency } from './skillhub-lifecycle.ts'

export interface SkillHubRouteConfig {
  deploymentMode?: string | undefined
  skillhubCatalogFile?: string | undefined
  skillhubInstallFile?: string | undefined
  skillhubRoot?: string | undefined
  skillhubSnapshotFile?: string | undefined
  skillhubApiBase?: string | undefined
  skillhubCommand?: string | undefined
}

export interface SkillHubRouteDeps {
  config: SkillHubRouteConfig
  identity: RequestIdentity
  skillhubRuntime: SkillHubRuntime | undefined
  isRealmAdmin: (identity: RequestIdentity) => boolean
  readJson: (req: IncomingMessage) => Promise<Record<string, unknown>>
  writeJson: (res: ServerResponse, status: number, value: unknown) => void
  resolveSkillDependencies?: ((id: string, commands: string[]) => Promise<SkillDependency[]>) | undefined
}

export async function handleSkillHubRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  deps: SkillHubRouteDeps,
): Promise<boolean> {
  if (!pathname.startsWith('/lumo/api/skillhub/')) return false
  const { config, identity, skillhubRuntime, isRealmAdmin, readJson, writeJson } = deps
  const skillhubUrl = new URL(req.url ?? '/', 'http://lumo.local')
  const skillhubConfig = (): SkillHubConfig => ({
    catalogFile: resolve(config.skillhubCatalogFile ?? '.lumo/skillhub-catalog.json'),
    installFile: resolve(config.skillhubInstallFile ?? '.lumo/skillhub-installs.json'),
    root: resolve(config.skillhubRoot ?? '.lumo/skills'),
    snapshotFile: resolve(config.skillhubSnapshotFile ?? '.lumo/skill-snapshot.json'),
    apiBase: config.skillhubApiBase ?? 'https://api.skillhub.cn',
    command: config.skillhubCommand ?? 'skillhub',
    runtime: skillhubRuntime,
    resolveSkillDependencies: deps.resolveSkillDependencies,
    preinstalledRepositories: [
      'https://github.com/dsh-market/dsh-market.git',
      'RevolutionLA/dsh-dream-skin',
      'bowenliang123/dsh-context',
      'Han-1413141/dsh-cost-meter',
      'liustack/modlens',
      'NanmiCoder/dsh-agent-teams',
    ],
  })
  const canInstall = Boolean(skillhubRuntime) && (config.deploymentMode !== 'cluster' || isRealmAdmin(identity))

  if (req.method === 'GET' && pathname === '/lumo/api/skillhub/lifecycle') {
    try { writeJson(res, 200, { items: await listSkillLifecycle(skillhubConfig()), canManage: canInstall }) }
    catch (error) { writeJson(res, 502, { error: error instanceof Error ? error.message : 'SkillHub lock unavailable' }) }
    return true
  }
  const action = pathname.slice('/lumo/api/skillhub/'.length)
  if (req.method === 'POST' && ['preview-upgrade', 'apply-upgrade', 'uninstall', 'revoke'].includes(action)) {
    if (!skillhubRuntime) { writeJson(res, 501, { error: 'capability_unavailable' }); return true }
    if (!canInstall) { writeJson(res, 403, { error: 'forbidden' }); return true }
    if (!deps.resolveSkillDependencies && action !== 'revoke') {
      writeJson(res, 503, { error: 'dependency_inventory_unavailable', message: '持久化角色和智能体引用不可用，不能安全变更技能' }); return true
    }
    let body: Record<string, unknown>
    try { body = await readJson(req) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }); return true }
    const owner = JSON.stringify({ realm: identity.realm, userId: identity.userId, projectId: identity.projectId ?? '' })
    const cfg = skillhubConfig()
    try {
      if (action === 'apply-upgrade') {
        const { planId, expectedDigest, baseDigest } = body
        if (typeof planId !== 'string' || typeof expectedDigest !== 'string' || typeof baseDigest !== 'string') throw new TypeError('planId, expectedDigest and baseDigest are required')
        writeJson(res, 200, { items: await applySkillUpgrade(cfg, { planId, expectedDigest, baseDigest }, owner) })
      } else {
        const { id } = body
        if (typeof id !== 'string' || id.length > 128) throw new TypeError('invalid id')
        const kind = body['kind'] ?? 'skill'
        if (kind !== 'skill' && kind !== 'pack') throw new TypeError('invalid kind')
        if (action === 'preview-upgrade') {
          if (kind !== 'skill') throw new TypeError('preview constituent skill upgrades individually')
          if (body['version'] !== undefined) throw new TypeError('the configured SkillHub CLI selects by slug; the downloaded bundle digest is the authoritative version')
          writeJson(res, 200, await previewSkillUpgrade(cfg, id, owner))
        } else if (action === 'uninstall') {
          if (typeof body['expectedDigest'] !== 'string') throw new TypeError('expectedDigest is required')
          writeJson(res, 200, { items: await uninstallSkill(cfg, id, body['expectedDigest'], kind) })
        } else {
          if (typeof body['digest'] !== 'string') throw new TypeError('digest is required')
          writeJson(res, 200, { items: await revokeSkillVersion(cfg, id, body['digest'], kind) })
        }
      }
    } catch (error) { writeJson(res, error instanceof TypeError ? 409 : 502, { error: error instanceof Error ? error.message : 'SkillHub lifecycle operation failed' }) }
    return true
  }

  if (req.method === 'GET' && (pathname === '/lumo/api/skillhub/catalog' || pathname === '/lumo/api/skillhub/refresh')) {
    const cachedOnly = pathname === '/lumo/api/skillhub/catalog' && skillhubUrl.searchParams.get('cached') === '1'
    try { writeJson(res, 200, { ...await loadCatalog(skillhubConfig(), cachedOnly), canInstall }) } catch (error) { writeJson(res, 502, { error: error instanceof Error ? error.message : 'skillhub catalog unavailable' }) }
    return true
  }
  if (req.method === 'GET' && pathname === '/lumo/api/skillhub/search') {
    const kind = skillhubUrl.searchParams.get('kind') ?? 'skill'
    if (kind !== 'skill' && kind !== 'pack' && kind !== 'plugin') { writeJson(res, 400, { error: 'invalid kind' }); return true }
    const q = (skillhubUrl.searchParams.get('q') ?? '').slice(0, 120)
    const category = (skillhubUrl.searchParams.get('category') ?? '').slice(0, 40)
    const limit = Number.parseInt(skillhubUrl.searchParams.get('limit') ?? '60', 10)
    const page = Number.parseInt(skillhubUrl.searchParams.get('page') ?? '1', 10)
    try { writeJson(res, 200, await searchCatalog(skillhubConfig(), { kind: kind as SkillHubKind, q, category, limit: Number.isFinite(limit) ? limit : 60, page: Number.isFinite(page) && page > 0 ? page : 1 })) } catch (error) { writeJson(res, 502, { error: error instanceof Error ? error.message : 'skillhub search failed' }) }
    return true
  }
  if (req.method === 'POST' && pathname === '/lumo/api/skillhub/install') {
    if (!skillhubRuntime) {
      writeJson(res, 501, { error: 'capability_unavailable', message: '当前部署形态未启用本地技能安装，请通过注册表发布或切换本地单机工作台' }); return true
    }
    if (config.deploymentMode === 'cluster' && !isRealmAdmin(identity)) {
      writeJson(res, 403, { error: 'forbidden', message: '共享运行时的技能、专家包和插件安装需要管理员权限' }); return true
    }
    let body: Record<string, unknown>
    try { body = await readJson(req) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }); return true }
    const kind = body['kind']; const id = body['id']
    if (kind !== 'skill' && kind !== 'pack' && kind !== 'plugin') { writeJson(res, 400, { error: 'invalid kind' }); return true }
    if (typeof id !== 'string' || id.length === 0 || id.length > 128) { writeJson(res, 400, { error: 'invalid id' }); return true }
    if (body['expectedDigest'] !== undefined && typeof body['expectedDigest'] !== 'string') { writeJson(res, 400, { error: 'invalid expectedDigest' }); return true }
    try { writeJson(res, 200, await installItem(skillhubConfig(), kind, id, body['expectedDigest'] as string | undefined)) } catch (error) { writeJson(res, error instanceof TypeError ? 400 : 502, { error: error instanceof Error ? error.message : 'install failed' }) }
    return true
  }
  return false
}
