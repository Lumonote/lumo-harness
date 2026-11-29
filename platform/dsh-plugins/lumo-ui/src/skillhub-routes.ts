import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import { installItem, loadCatalog, searchCatalog, type SkillHubConfig, type SkillHubKind } from './skillhub.ts'
import type { SkillHubRuntime } from './skillhub-runtime.ts'
import type { RequestIdentity } from './identity.ts'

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
    try { writeJson(res, 200, await installItem(skillhubConfig(), kind, id)) } catch (error) { writeJson(res, error instanceof TypeError ? 400 : 502, { error: error instanceof Error ? error.message : 'install failed' }) }
    return true
  }
  return false
}
