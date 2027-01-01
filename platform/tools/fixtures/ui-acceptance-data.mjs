import upstreamPin from '../../dsh-pin.json' with { type: 'json' }
import platformPackage from '../../package.json' with { type: 'json' }

const account = { mode: 'session', provider: 'lumo-governance', username: 'ui-fixture', displayName: '隔离验收用户', userId: 'ui-fixture', realm: 'ui-fixture', roles: ['platform_admin', 'realm_admin'], department: '', clientIp: '127.0.0.1', captchaMode: 'always', localAuthEnabled: true, authMethod: 'local' }
const overview = { generatedAt: '2026-11-09T00:00:00Z', deployment: { mode: 'cluster', label: '隔离验收集群', storage: 'postgres', middleware: [], distributed: false, desktop: false, clusterReady: true, clusterOnly: true }, services: {}, cluster: { nodes: [] }, projects: [], flows: [], connectors: [], plugins: [] }
const emptyRead = { ok: true, status: 200, data: {} }
const responses = {
  '/lumo/api/overview': overview,
  '/lumo/api/capabilities': { organization: true, clusterReady: true },
  '/lumo/api/governance': { local: false, features: emptyRead, departments: emptyRead, roles: emptyRead, catalog: emptyRead, effective: emptyRead, permissions: emptyRead },
  '/lumo/api/delegations': { tasks: [] }, '/lumo/api/users': { users: [], total: 0, has_more: false },
  '/lumo/api/agent-presets': { agent_presets: [] }, '/lumo/api/workers': { workers: [] },
  '/lumo/api/projects': { projects: [] }, '/lumo/api/cluster-capabilities': { organization: true, clusterReady: true },
  '/lumo/api/registry/artifacts': { items: [], source: 'registry_index', state: 'discoverable' },
  '/lumo/api/registry/installations': { items: [], source: 'provisioner_reports' },
  '/lumo/api/registry/rollouts': { items: [], source: 'desired_state', channel: 'stable' },
  '/lumo/api/knowledge/sources': { realm: 'ui-fixture', state: 'synchronized', sources: [] },
  '/lumo/api/knowledge/library/folders': { folders: [] }, '/lumo/api/knowledge/library/files': { files: [] },
  '/lumo/api/knowledge/library/editor-identity': { editorIdentity: 'a'.repeat(64) },
  '/lumo/api/creative-history': { records: [] },
  '/lumo/api/automation-bindings': { items: [] },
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
  '/lumo/api/collaboration/threads': { threads: [], capabilities: { threadRegistry: false, controlState: false }, pagination: { nextTaskCursor: '', nextThreadCursor: '', taskCount: 0 }, missingSessionRefs: 0, errors: [] },
  '/lumo/api/desktop-nodes': { nodes: [] },
  '/lumo/api/connectors': { connectors: [] },
  '/lumo/api/connector-approvals': { approvals: [] },
  // Match the live BFF contracts, including reads launched together by a panel.
  // Empty records and unavailable execution providers keep this fixture read-only.
  '/lumo/api/connector-executions/unresolved': { items: [], nextCursor: '' },
  '/lumo/api/run-tree': { seq: 0, nodes: [] },
  '/lumo/api/asks': { asks: [] },
  '/lumo/api/dual/asks': { asks: [] },
  '/lumo/api/connectors/capabilities': { manage: true, managedOAuth: false, draftRegistration: true },
  '/lumo/api/workforce/inbox': { items: [], total: 0, unread: 0, next_cursor: '' },
  '/lumo/api/workforce/flow-inbox': { items: [], next_cursor: '' },
  '/lumo/api/workforce/automation-inbox': { items: [], next_cursor: '' },
  '/lumo/api/workforce/progress': { items: [], summary: { total: 0, active: 0, blocked: 0, overdue: 0, stale: 0, awaiting_review: 0, accepted: 0, at_risk: 0 }, summary_scope: 'filtered_scope', next_cursor: '', by_worker_kind: { employee: { total: 0 }, agent: { total: 0 }, unassigned: { total: 0 } } },
  '/lumo/api/team-quality/catalog': { available: false, scope: { realm: identity.realm, ownerUserId: identity.userId, projectId: 'fixture-project' }, suites: [], configurations: [] },
  '/lumo/api/team-quality/collections': [],
  '/lumo/api/scheduler/clusters': { clusters: [], enforced: false, suspect_ms: 30000, down_ms: 120000, version_gate: false, fleet_version: '', version_consistent: true, version_declared_clusters: 0 },
  '/lumo/api/model-operations/deployments': [],
  '/lumo/api/model-operations/metering/pending': [],
  '/lumo/api/identity-provider': { enabled: false, realm: identity.realm },
  '/lumo/api/recovery-requests': { requests: [], provider: { enabled: false, id: '', operations: [], scopes: [] }, actor: { user_id: identity.userId, realm: identity.realm } },
  '/lumo/api/projects/directory': { projects: [], summary: { total: 0, active: 0, archived: 0 }, total: 0, offset: 0, limit: 20, hasMore: false },
  '/lumo/api/roles': { roles: [] },
  '/lumo/api/departments': { departments: [] },
}

const clusterOnlyReads = new Set(['/identity-provider', '/workforce/inbox', '/workforce/flow-inbox', '/workforce/automation-inbox', '/workforce/progress', '/recovery-requests', '/storage/quota', '/collaboration/threads', '/connectors/capabilities'].map(path => '/lumo/api' + path))
const localUnavailableReads = {
  '/lumo/api/scheduler/clusters': '本地单机没有调度集群注册表',
  '/lumo/api/model-operations/deployments': '本地单机没有平台模型管理服务',
  '/lumo/api/model-operations/metering/pending': '本地单机没有平台模型管理服务',
  '/lumo/api/registry/artifacts': '本地单机没有已连接的制品注册表；只能显示运行时配置，不能声明可发现制品。',
  '/lumo/api/registry/installations': '本地单机没有 Provisioner 节点回报；不能声明制品已经部署。',
  '/lumo/api/registry/rollouts': '本地单机没有已连接的制品注册表，无法读取或更新部署期望状态。',
}

/** Deterministic reads only; unsupported service reads remain explicit failures. */
export function fixtureResponse(url, mode = 'cluster') {
  const path = url.pathname
  const runtime = { ...overview, deployment: { ...overview.deployment, mode, storage: mode === 'local' ? 'sqlite' : 'postgres', distributed: mode === 'cluster', desktop: mode === 'local', clusterReady: mode === 'cluster', clusterOnly: mode === 'cluster', label: `隔离验收 ${mode}` } }
  const ok = body => ({ status: 200, body })
  if (path === '/lumo/api/overview') return ok(runtime)
  if (path === '/lumo/api/ops/diagnostics') {
    if (mode === 'local') return { status: 501, body: { error: '本机模式未连接服务器' } }
    return ok({
      schema: 1, sampledAt: runtime.generatedAt, mode, clusterReady: runtime.deployment.clusterReady,
      platformVersion: platformPackage.version, dshVersion: upstreamPin.tag.replace(/^dsh-v/u, ''),
      targetVersion: upstreamPin.tag.replace(/^dsh-v/u, ''), targetSha: upstreamPin.sha, reportedSha: upstreamPin.sha,
      process: { node: '24.22.3', uptimeSeconds: 3720, rssBytes: 536870912, heapUsedBytes: 67108864, heapTotalBytes: 134217728 },
      services: { projects: 'ok', scheduler: 'ok', governance: 'ok', connector: 'failed' },
      storage: 'postgres', database: 'ok', objectStore: 'disabled', knowledgeInstalled: true,
      agents: { state: mode === 'cluster' ? 'ok' : 'disabled', total: 2, online: 1, activeTasks: 1 },
      tasks: { state: mode === 'cluster' ? 'ok' : 'disabled', sampled: 3, queued: 1, running: 1, agentsQueued: 0, agentsRunning: 1, assigned: 0, failed: 1, blocked: 0, lastFailureAt: runtime.generatedAt },
    })
  }
  if (path === '/lumo/api/capabilities' || path === '/lumo/api/cluster-capabilities') return ok({ organization: mode === 'cluster', clusterReady: mode === 'cluster', sharedRuntimeInstall: true })
  if (mode !== 'cluster' && clusterOnlyReads.has(path)) return { status: 403, body: { error: 'CLUSTER_ONLY', message: '该功能仅在就绪的集群模式可用' } }
  if (mode === 'local' && path in localUnavailableReads) return { status: 501, body: { error: localUnavailableReads[path] } }
  if (path === '/lumo/api/remote-hosts' || path === '/lumo/api/remote-hosts/asks') {
    if (mode !== 'local') return { status: 404, body: { error: 'remote_hosts_disabled' } }
    return ok(path.endsWith('/asks') ? { asks: [] } : { hosts: [], target: { version: platformPackage.version, dshSha: upstreamPin.sha, dshTag: upstreamPin.tag } })
  }
  if (path === '/lumo/api/environment/device' || path === '/lumo/api/environment/servers') {
    if (mode !== 'local') return { status: 404, body: { error: 'not_found' } }
    // The native bridge responds, but its device-agent binary is absent and no
    // enrollment exists. This is the desktop's real disabled initial state.
    return ok(path.endsWith('/servers') ? { servers: [] } : { available: false, config: null, runners: [], status: { state: 'unconfigured', connected: false, paused: false } })
  }
  if (path === '/lumo/api/remote-computer') return mode === 'local' ? ok({ requests: [] }) : { status: 404, body: { error: 'remote_computer_local_only' } }
  if (path === '/lumo/api/computer-use') return mode === 'local'
    ? ok({ enabled: false, phase: 'disabled', authorizedSessionId: null, ownerSessionId: null, startedAt: null, lastActivityAt: null, inFlight: 0, events: [], provider: null, platform: 'fixture', nativeSupport: false, controlRevision: 0 })
    : { status: 404, body: { error: 'computer_use_local_only' } }
  if (path === '/lumo/api/device-actions' || path === '/lumo/api/device-actions/calls') {
    if (mode !== 'local') return { status: 501, body: { error: '本机设备动作不可用（仅桌面单机版；或桌面端未提供端点）' } }
    return ok(path.endsWith('/calls') ? { calls: [] } : { actions: [], switches: { enabled: false, input: false, always_ask: true } })
  }
  if (path === '/lumo/api/run-tree/events') return { status: 200, eventStream: 'event: hello\ndata: {"seq":0}\n\n' }
  if (path === '/lumo/api/diff-review') {
    const session = url.searchParams.get('session') ?? ''
    return ok({ session_ref: session, entries: session === 'ui-fixture-diff' ? [{
      version: 1, session_id: session, agent_id: 'fixture-agent', provider_id: 'fixture-provider', model_id: 'fixture-model',
      call_id: 'fixture-edit-1', tool: 'str_replace_editor', file: 'src/quality-gate.ts', source: 'file-snapshot', seq: 1, time: 1796688000000,
      before: 'export const gate = "pending";\n', after: 'export const gate = "passed";\n',
    }] : [] })
  }
  if (path === '/lumo/api/asks/events') return { status: 200, eventStream: ': fixture ready\n\n' }
  if (path === '/lumo/api/ops/token-usage') return ok({ from: url.searchParams.get('from') ?? '2026-11-28', to: url.searchParams.get('to') ?? '2026-12-04', totals: { tokens: 0, cost_usd: 0 }, daily: [], top_models: [], top_users: [], top_projects: [] })
  if (path === '/lumo/api/storage/quota') {
    const projectId = url.searchParams.get('project_id') ?? ''
    return ok({ quota: { scope: projectId ? 'project' : 'realm', project_id: projectId, limit_bytes: null, used_bytes: 0, revision: 1, by_kind: {} }, accounting: 'retained-logical-reference-bytes', coverage: ['session-attachment', 'run-file', 'task-artifact', 'knowledge-file'], excluded: ['session-log', 'spill', 'backup', 'unregistered-legacy-content'], physical_gc_authorized: false })
  }
  if (path === '/lumo/api/skillhub/search') {
    const kind = url.searchParams.get('kind')
    const query = (url.searchParams.get('q') ?? '').toLowerCase()
    const values = (kind === 'skill' ? catalogSkills : catalogPacks).filter(value => `${value.name} ${value.description}`.toLowerCase().includes(query))
    return ok({ source: 'seed', kind, q: query, page: 1, pageSize: 24, total: values.length, skills: kind === 'skill' ? values : [], packs: kind === 'pack' ? values : [], plugins: [] })
  }
  if (path === '/lumo/api/agent-presets') return ok({ ...emptyPages[path], local: mode === 'local' })
  if (path === '/lumo/api/governance') {
    if (mode !== 'local') return ok({ ...responses[path], local: false })
    const unavailable = capability => ({ ok: false, status: 501, data: { error: `本地单机不提供${capability}；请连接服务器形态。` }, error: 'local_capability_unavailable' })
    return ok({ local: true, features: unavailable('治理策略'), departments: unavailable('组织目录'), roles: unavailable('角色目录'), permissions: unavailable('权限判定'), catalog: { ok: true, status: 200, data: { skills: [] } }, effective: { ok: true, status: 200, data: { skills: [] } } })
  }
  if (path === '/lumo/api/skills/demos/upstream') return ok({ available: false, error: '隔离验收不访问外部示例', skill: url.searchParams.get('skill') })
  if (path in emptyPages) return ok(emptyPages[path])
  if (path in responses) return ok(responses[path])
  if (path === '/lumo/api/knowledge/vault/status') return { status: 404, body: { error: 'not_installed' } }
  return { status: 501, body: { error: `unimplemented_fixture_read:${path}` } }
}

