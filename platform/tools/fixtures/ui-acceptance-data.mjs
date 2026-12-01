const account = { mode: 'session', provider: 'lumo-governance', username: 'ui-fixture', displayName: '隔离验收用户', userId: 'ui-fixture', realm: 'ui-fixture', roles: ['platform_admin', 'realm_admin'], department: '', clientIp: '127.0.0.1', captchaMode: 'always', localAuthEnabled: true, authMethod: 'local' }
const overview = { generatedAt: '2026-11-09T00:00:00Z', deployment: { mode: 'cluster', label: '隔离验收集群', storage: 'postgres', middleware: [], distributed: false, desktop: false, clusterReady: true, clusterOnly: true }, services: {}, cluster: { nodes: [] }, projects: [], flows: [], connectors: [], plugins: [] }
const emptyRead = { ok: true, status: 200, data: {} }
const responses = {
  '/lumo/api/overview': overview,
  '/lumo/api/capabilities': { organization: true, clusterReady: true },
  '/lumo/api/governance': { local: false, features: emptyRead, departments: emptyRead, roles: emptyRead, catalog: emptyRead, effective: emptyRead, permissions: emptyRead },
  '/lumo/api/delegations': { tasks: [] }, '/lumo/api/users': { users: [] },
  '/lumo/api/agent-presets': { agent_presets: [] }, '/lumo/api/workers': { workers: [] },
  '/lumo/api/projects': { projects: [] }, '/lumo/api/cluster-capabilities': { organization: true, clusterReady: true },
  '/lumo/api/registry/artifacts': { items: [], source: 'registry_index', state: 'discoverable' },
  '/lumo/api/registry/installations': { items: [], source: 'provisioner_reports' },
  '/lumo/api/registry/rollouts': { items: [], source: 'desired_state', channel: 'stable' },
  '/lumo/api/knowledge/sources': { realm: 'ui-fixture', state: 'synchronized', sources: [] },
  '/lumo/api/knowledge/library/folders': { folders: [] }, '/lumo/api/knowledge/library/files': { files: [] },
  '/auth/account': account, '/auth/account/sessions': { sessions: [] }, '/auth/account/security-events': { events: [] },
  '/auth/account/mfa': { configured: false, enabled: false }, '/auth/account/passkeys': { configured: false, passkeys: [] },
}

const identity = { realm: 'ui-fixture', userId: 'ui-fixture' }
const fixtureSkills = [
  { name: 'open-design', description: '以设计产物为目标完成需求、布局与验收。', invocation: { userInvocable: true, modelInvocable: true }, source: 'bundled', provider: 'fixture' },
  { name: 'ppt-master', description: '生成可编辑的演示文稿。', invocation: { userInvocable: true, modelInvocable: true }, source: 'bundled', provider: 'fixture' },
]
const expert = { id: 'expert-layout', name: '跨团队交付与质量验收专家', description: '明确目标与交付标准，分析依赖，引用技能完成任务，并独立验证结果。'.repeat(5), provider: 'fixture-provider-with-long-name', model_ref: 'fixture-model-reference-with-long-name', owner_user_id: identity.userId, revision: 1, version: '1.0.0', status: 'active', max_concurrency: 1, connector_ids: [], knowledge_space_ids: [], output_profile: 'text' }
const catalogSkills = [{ id: 'layout-review', name: '长名称技能与复杂页面响应式布局检查', description: '检查页面、表单、目录与长文本布局。'.repeat(8), tag: '测试与交付', source: 'fixture', command: 'layout-review-with-long-command-reference', verified: true, rating: 5, downloads: 20 }]
const catalogPacks = [{ id: 'quality-expert', name: '交付质量专家模板', description: '组织实施、测试与独立评审。', role: '交付专家', category: '测试与交付', skills: 2, source: 'fixture' }]
const catalog = { source: 'seed', generatedAt: '2026-12-01T00:00:00Z', counts: { skills: 1, packs: 1, plugins: 0 }, categories: { skills: ['全部', '测试与交付'], packs: ['全部', '测试与交付'] }, skills: catalogSkills, packs: catalogPacks, plugins: [], installed: { skills: [], packs: [], plugins: [] } }
const emptyPages = {
  '/lumo/api/connected-servers': { connections: [] },
  '/lumo/api/skills': { complete: true, skills: fixtureSkills },
  '/lumo/api/skills/demos': { complete: true, demos: [] },
  '/lumo/api/skillhub/catalog': catalog,
  '/lumo/api/agent-presets': { agent_presets: [expert] },
  '/lumo/api/acp/rooms': { identity, rooms: [] },
  '/lumo/api/acp/engines': { engines: [{ id: 'codex', label: 'Codex', available: false, reason: '隔离验收不启动真实引擎' }] },
  '/lumo/api/acp/sessions': { identity, sessions: [] },
  '/lumo/api/acp/agents': { identity, agents: [] },
  '/lumo/api/acp/asks': { asks: [] },
  '/lumo/api/collaboration/teams': { teams: [], capabilities: null },
  '/lumo/api/collaboration/threads': { tasks: [], threads: [], page: { hasMore: false } },
  '/lumo/api/desktop-nodes': { nodes: [] },
  '/lumo/api/connectors': { connectors: [] },
  '/lumo/api/connector-approvals': { approvals: [] },
  '/lumo/api/projects/directory': { projects: [], summary: { total: 0, active: 0, archived: 0 }, total: 0, offset: 0, limit: 20, hasMore: false },
  '/lumo/api/roles': { roles: [] },
  '/lumo/api/departments': { departments: [] },
}

/** Deterministic reads only; unsupported service reads remain explicit failures. */
export function fixtureResponse(url, mode = 'cluster') {
  const path = url.pathname
  const runtime = { ...overview, deployment: { ...overview.deployment, mode, desktop: mode === 'local', clusterReady: mode === 'cluster', clusterOnly: mode === 'cluster', label: `隔离验收 ${mode}` } }
  const ok = body => ({ status: 200, body })
  if (path === '/lumo/api/overview') return ok(runtime)
  if (path === '/lumo/api/capabilities' || path === '/lumo/api/cluster-capabilities') return ok({ organization: mode === 'cluster', clusterReady: mode === 'cluster' })
  if (path === '/lumo/api/skillhub/search') {
    const kind = url.searchParams.get('kind')
    const query = (url.searchParams.get('q') ?? '').toLowerCase()
    const values = (kind === 'skill' ? catalogSkills : catalogPacks).filter(value => `${value.name} ${value.description}`.toLowerCase().includes(query))
    return ok({ source: 'seed', kind, q: query, page: 1, pageSize: 24, total: values.length, skills: kind === 'skill' ? values : [], packs: kind === 'pack' ? values : [], plugins: [] })
  }
  if (path === '/lumo/api/agent-presets') return ok({ ...emptyPages[path], local: mode === 'local' })
  if (path === '/lumo/api/governance') return ok({ ...responses[path], local: mode === 'local' })
  if (path === '/lumo/api/skills/demos/upstream') return ok({ available: false, error: '隔离验收不访问外部示例', skill: url.searchParams.get('skill') })
  if (path in emptyPages) return ok(emptyPages[path])
  if (path in responses) return ok(responses[path])
  if (path === '/lumo/api/knowledge/vault/status') return { status: 404, body: { error: 'not_installed' } }
  return { status: 501, body: { error: `unimplemented_fixture_read:${path}` } }
}

