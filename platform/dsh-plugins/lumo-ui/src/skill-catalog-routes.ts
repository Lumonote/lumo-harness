import { safeID } from './knowledge-inputs.ts'
import type { SkillRegistryService } from './acp-skills.ts'
import { readFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import type { UpstreamResult } from './upstream-result.ts'
import { discoverSkillDemos, resolveSkillDemoAsset, type SkillDemo } from './skill-demos.ts'
import { allowedAssetUrl, createUpstreamDemoService, type GallerySkill, type UpstreamDemoService } from './upstream-demos.ts'
import type { SkillHubRuntime } from './skillhub-runtime.ts'
import { LocalAssetError, type LocalAssetStore } from './local-assets.ts'
import { upstream, writeJson, readBody, readJson, requireClusterReady, writeUpstream, type ApiRequest } from './http-runtime.ts'

function writeLocalAssetError(res: ServerResponse, error: unknown): void {
  const status = error instanceof LocalAssetError ? error.status
    : error instanceof RangeError ? 413
      : error instanceof SyntaxError ? 400 : 500
  writeJson(res, status, { error: error instanceof Error ? error.message : '本地资产操作失败。' })
}

let upstreamDemoService: UpstreamDemoService | undefined
function upstreamDemos(): UpstreamDemoService {
  return upstreamDemoService ??= createUpstreamDemoService()
}

export async function handleSkillCatalogRoutes(
  { config, identity, req, res, pathname }: ApiRequest,
  skills: SkillRegistryService | undefined, skillhubRuntime: SkillHubRuntime | undefined, localAssets: LocalAssetStore | undefined,
): Promise<boolean> {
  if (req.method === 'GET' && pathname === '/lumo/api/skills/demos/upstream') {
    const skill = new URL(req.url ?? '/', 'http://lumo.local').searchParams.get('skill')
    if (skill !== 'ppt-master' && skill !== 'open-design') {
      writeJson(res, 400, { error: 'skill must be ppt-master or open-design' })
      return true
    }
    writeJson(res, 200, await upstreamDemos().gallery(skill satisfies GallerySkill))
    return true
  }

  if (req.method === 'GET' && pathname === '/lumo/api/skills/demos/upstream/asset') {
    const upstream = allowedAssetUrl(new URL(req.url ?? '/', 'http://lumo.local').searchParams.get('url') ?? '')
    const asset = upstream === undefined ? undefined : await upstreamDemos().asset(upstream)
    if (asset === undefined) {
      writeJson(res, upstream === undefined ? 403 : 404, { error: upstream === undefined ? 'upstream host is not allowed' : 'upstream demo asset unavailable' })
      return true
    }
    // 第三方仓库的 SVG 也可能带脚本：与本地示例一样沙箱化输出。
    res.writeHead(200, {
      'content-type': asset.contentType,
      'content-length': asset.body.byteLength,
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:",
    })
    res.end(asset.body)
    return true
  }

  if (req.method === 'GET' && (pathname === '/lumo/api/skills/demos' || pathname === '/lumo/api/skills/demos/asset')) {
    if (skills === undefined) {
      writeJson(res, 503, { error: '本地技能 registry 尚未装配。' })
      return true
    }
    let snapshot: Awaited<ReturnType<SkillRegistryService['snapshot']>>
    try { snapshot = await skills.snapshot() } catch (error) {
      writeJson(res, 502, { error: error instanceof Error ? error.message : 'skill registry unavailable' })
      return true
    }
    const directories = new Map<string, string>()
    for (const skill of snapshot.skills) {
      if (skill.invocation.userInvocable && skill.resourceBase?.kind === 'directory') directories.set(skill.name, skill.resourceBase.path)
    }
    if (pathname === '/lumo/api/skills/demos') {
      const demos: Array<SkillDemo & { url: string }> = []
      for (const [skill, directory] of directories) {
        for (const demo of discoverSkillDemos(skill, directory)) {
          demos.push({ ...demo, url: `/lumo/api/skills/demos/asset?skill=${encodeURIComponent(skill)}&path=${encodeURIComponent(demo.path)}` })
        }
      }
      writeJson(res, 200, { complete: snapshot.complete, demos })
      return true
    }
    const params = new URL(req.url ?? '/', 'http://lumo.local').searchParams
    const directory = directories.get(params.get('skill') ?? '')
    const asset = directory === undefined ? undefined : resolveSkillDemoAsset(directory, params.get('path') ?? '')
    if (asset === undefined) {
      writeJson(res, 404, { error: 'skill demo asset not found' })
      return true
    }
    let body: Buffer
    try { body = readFileSync(asset.file) } catch {
      writeJson(res, 404, { error: 'skill demo asset not found' })
      return true
    }
    // 示例来自第三方仓库：SVG/HTML 一律沙箱化，不允许它们在 Lumo 同源下执行脚本或发请求。
    res.writeHead(200, {
      'content-type': asset.contentType,
      'content-length': body.length,
      'cache-control': 'private, max-age=300',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "sandbox; default-src 'none'; img-src data: 'self'; style-src 'unsafe-inline'; font-src data:",
    })
    res.end(body)
    return true
  }

  if (req.method === 'GET' && pathname === '/lumo/api/skills') {
    if (skills === undefined) {
      writeJson(res, 503, { error: '本地技能 registry 尚未装配。' })
      return true
    }
    try {
      const snapshot = await skills.snapshot()
      writeJson(res, 200, {
        complete: snapshot.complete,
        skills: snapshot.skills.map(skill => ({
          name: skill.name, description: skill.description, whenToUse: skill.whenToUse,
          invocation: skill.invocation, source: skill.source, provider: skill.provider,
        })),
      })
    } catch (error) {
      writeJson(res, 502, { error: error instanceof Error ? error.message : 'skill registry unavailable' })
    }
    return true
  }

  if (req.method === 'GET' && pathname === '/lumo/api/governance') {
    if (config.deploymentMode === 'local') {
      const unavailable = (capability: string): UpstreamResult => ({ ok: false, status: 501, data: { error: `本地单机不提供${capability}；请连接服务器形态。` }, error: 'local_capability_unavailable' })
      const localSkills = localAssets?.listSkills(identity) ?? []
      writeJson(res, 200, {
        local: true,
        features: unavailable('治理策略'), departments: unavailable('组织目录'), roles: unavailable('角色目录'),
        catalog: { ok: true, status: 200, data: { skills: localSkills } },
        effective: { ok: true, status: 200, data: { skills: localSkills } }, permissions: unavailable('权限判定'),
      })
      return true
    }
    const effectivePath = `/v1/users/${encodeURIComponent(identity.userId)}/effective-skills?project_id=${encodeURIComponent(identity.projectId ?? config.projectId)}`
    const projectID = identity.projectId ?? config.projectId
    const [features, departments, roles, catalog, effective, permissions] = await Promise.all([
      upstream(config, identity, 'governance', '/v1/features', req),
      upstream(config, identity, 'governance', '/v1/departments/tree', req),
      upstream(config, identity, 'governance', '/v1/roles', req),
      upstream(config, identity, 'governance', '/v1/skills', req),
      upstream(config, identity, 'governance', effectivePath, req),
      upstream(config, identity, 'governance', `/v1/effective-permissions?project_id=${encodeURIComponent(projectID)}`, req),
    ])
    writeJson(res, 200, { features, departments, roles, catalog, effective, permissions })
    return true
  }

  if (req.method === 'POST' && pathname === '/lumo/api/governance/skills') {
    if (localAssets !== undefined) {
      try {
        const created = localAssets.createSkill(identity, await readJson(req))
        await skillhubRuntime?.refresh()
        writeJson(res, 201, created)
      } catch (error) { writeLocalAssetError(res, error) }
      return true
    }
    try { writeUpstream(res, await upstream(config, identity, 'governance', '/v1/skills', req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const governedSkill = pathname.match(/^\/lumo\/api\/governance\/skills\/([^/]+)$/u)
  if (governedSkill !== null && (req.method === 'PATCH' || req.method === 'DELETE')) {
    const skillID = safeID(governedSkill[1])
    if (skillID === undefined) { writeJson(res, 400, { error: 'invalid skill id' }); return true }
    if (localAssets === undefined) { writeJson(res, 405, { error: 'method not allowed' }); return true }
    try {
      if (req.method === 'DELETE') {
        localAssets.deleteSkill(identity, skillID)
        await skillhubRuntime?.refresh()
        res.writeHead(204, { 'cache-control': 'no-store' }); res.end()
      } else {
        const updated = localAssets.updateSkill(identity, skillID, await readJson(req))
        await skillhubRuntime?.refresh()
        writeJson(res, 200, updated)
      }
    } catch (error) { writeLocalAssetError(res, error) }
    return true
  }

  const skillAccess = pathname.match(/^\/lumo\/api\/governance\/skills\/([^/]+)\/(access|grants|revocations)(?:\/([^/]+))?$/u)
  if (skillAccess !== null) {
    if (!requireClusterReady(config, res)) return true
    const skillID = safeID(skillAccess[1]); const accessID = skillAccess[3] === undefined ? undefined : safeID(skillAccess[3])
    if (skillID === undefined || (skillAccess[3] !== undefined && accessID === undefined)) { writeJson(res, 400, { error: 'invalid skill access id' }); return true }
    const path = `/v1/skills/${encodeURIComponent(skillID)}/${skillAccess[2]}${accessID ? `/${encodeURIComponent(accessID)}` : ''}`
    if (req.method === 'GET' && skillAccess[2] === 'access' && !accessID) { writeUpstream(res, await upstream(config, identity, 'governance', path, req)); return true }
    if (req.method === 'DELETE' && skillAccess[2] !== 'access' && accessID) { writeUpstream(res, await upstream(config, identity, 'governance', path, req, 'DELETE')); return true }
    if (req.method === 'POST' && skillAccess[2] !== 'access' && !accessID) {
      try { writeUpstream(res, await upstream(config, identity, 'governance', path, req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
    writeJson(res, 405, { error: 'method not allowed' }); return true
  }

  const governedSkillPublish = pathname.match(/^\/lumo\/api\/governance\/skills\/([^/]+)\/versions\/([^/]+)\/publish$/u)
  if (governedSkillPublish !== null) {
    const skillID = safeID(governedSkillPublish[1]); const version = safeID(governedSkillPublish[2])
    if (skillID === undefined || version === undefined) { writeJson(res, 400, { error: 'invalid skill id or version' }); return true }
    if (req.method !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return true }
    writeUpstream(res, await upstream(config, identity, 'governance', `/v1/skills/${encodeURIComponent(skillID)}/versions/${encodeURIComponent(version)}/publish`, req, 'POST'))
    return true
  }

  const governedSkillVersions = pathname.match(/^\/lumo\/api\/governance\/skills\/([^/]+)\/versions(?:\/([^/]+))?$/u)
  if (governedSkillVersions !== null) {
    const skillID = safeID(governedSkillVersions[1]); const version = safeID(governedSkillVersions[2])
    if (skillID === undefined || (governedSkillVersions[2] !== undefined && version === undefined)) { writeJson(res, 400, { error: 'invalid skill id or version' }); return true }
    const upstreamPath = `/v1/skills/${encodeURIComponent(skillID)}/versions${version === undefined ? '' : `/${encodeURIComponent(version)}`}`
    if (localAssets !== undefined) {
      try {
        if (req.method === 'GET' && version !== undefined) writeJson(res, 200, localAssets.getSkillVersion(identity, skillID, version))
        else if (req.method === 'POST' && version === undefined) {
          const created = localAssets.createSkillVersion(identity, skillID, await readJson(req))
          await skillhubRuntime?.refresh()
          writeJson(res, 201, created)
        } else writeJson(res, 405, { error: 'method not allowed' })
      } catch (error) { writeLocalAssetError(res, error) }
      return true
    }
    if (req.method === 'GET') { writeUpstream(res, await upstream(config, identity, 'governance', upstreamPath, req)); return true }
    if (req.method === 'POST' && version === undefined) {
      try { writeUpstream(res, await upstream(config, identity, 'governance', upstreamPath, req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
  }

  if (pathname === '/lumo/api/agent-presets' && (req.method === 'GET' || req.method === 'POST')) {
    if (localAssets !== undefined) {
      try {
        if (req.method === 'GET') writeJson(res, 200, { agent_presets: localAssets.listAgentPresets(identity), local: true })
        else writeJson(res, 201, localAssets.createAgentPreset(identity, await readJson(req)))
      } catch (error) { writeLocalAssetError(res, error) }
      return true
    }
    if (req.method === 'GET') { writeUpstream(res, await upstream(config, identity, 'governance', '/v1/agent-presets', req)); return true }
    try { writeUpstream(res, await upstream(config, identity, 'governance', '/v1/agent-presets', req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const agentPreset = pathname.match(/^\/lumo\/api\/agent-presets\/([^/]+)$/u)
  if (agentPreset !== null && (req.method === 'GET' || req.method === 'PATCH' || req.method === 'DELETE')) {
    const presetID = safeID(agentPreset[1])
    if (presetID === undefined) { writeJson(res, 400, { error: 'invalid agent preset id' }); return true }
    if (localAssets !== undefined) {
      try {
        if (req.method === 'GET') {
          const preset = localAssets.listAgentPresets(identity).find(item => item.id === presetID)
          if (preset === undefined) throw new LocalAssetError(404, '找不到该专家。')
          writeJson(res, 200, preset)
        } else if (req.method === 'PATCH') writeJson(res, 200, localAssets.updateAgentPreset(identity, presetID, await readJson(req)))
        else { localAssets.deleteAgentPreset(identity, presetID); res.writeHead(204, { 'cache-control': 'no-store' }); res.end() }
      } catch (error) { writeLocalAssetError(res, error) }
      return true
    }
    if (req.method === 'GET') { writeUpstream(res, await upstream(config, identity, 'governance', `/v1/agent-presets/${encodeURIComponent(presetID)}`, req)); return true }
    if (req.method === 'DELETE') { writeJson(res, 405, { error: 'method not allowed' }); return true }
    try { writeUpstream(res, await upstream(config, identity, 'governance', `/v1/agent-presets/${encodeURIComponent(presetID)}`, req, 'PATCH', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }
  return false
}
