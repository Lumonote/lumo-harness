import { act, cleanup, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, vi } from 'vitest'
import { createLumoContext, type Registered, type SlashSource } from './client-context.ts'
import { apply } from '../../src/client/index.tsx'
import { overview, governance, skillhubCatalog } from './client-overview.ts'

export function mountLumo(): Registered[] {
  return mountLumoWithSources().registered
}

export function mountLumoWithSources(): { registered: Registered[]; sources: SlashSource[] } {
  const { context, registered, sources } = createLumoContext()
  apply(context as never)
  return { registered, sources }
}

// The shell mounts before a lazy surface imports its implementation. Wait for
// module evaluation and React's commit instead of racing the first DOM query.
export async function settleWorkbenchImports() {
  await act(() => vi.dynamicImportSettled())
}

export async function workToolsContent() {
  await settleWorkbenchImports()
  const dialog = await screen.findByRole('dialog', { name: '管理工作台' })
  return within(within(dialog).getByRole('main'))
}

// Each suite owns its mock response overrides. Reset all fields before every
// scenario, including after rejected or cancelled requests.
export function useWorkbenchFixture() {
  const calls: string[] = []
  const fixture = { calls, threadRows: [] as unknown[], fleetResponse: undefined as unknown, accountStatus: 200 }
  beforeEach(() => {
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
      clear: () => { values.clear() },
    })
    history.replaceState({}, '', '/')
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    })
    calls.length = 0
    fixture.threadRows = []
    fixture.fleetResponse = undefined
    fixture.accountStatus = 200
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = typeof input === 'string' ? input : input.toString()
      const url = new URL(path, 'http://lumo.test')
      calls.push(`${init?.method ?? 'GET'} ${path}`)
      const body =
        url.pathname === '/lumo/api/creative-history' ? (init?.method === 'POST'
          ? { record: { ...JSON.parse(init.body as string), realm: 'local', userId: 'palmer', projectId: 'growth', state: 'preparing', baseSeq: 0, versions: [], createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z' } }
          : { records: [] }) :
        url.pathname === '/lumo/api/collaboration/threads' ? fixture.fleetResponse ?? {} :
        url.pathname === '/lumo/api/projects/directory' ? {
          projects: [{ id: 'growth', name: '增长项目', status: 'active', yourRole: 'owner', memberCount: 2, createdAt: '2026-11-01T00:00:00Z' }],
          summary: { total: 1, active: 1, archived: 0 }, total: 1,
          limit: Number(url.searchParams.get('limit') ?? 20), offset: Number(url.searchParams.get('offset') ?? 0), hasMore: false,
        } :
        /^\/lumo\/api\/tasks\/[^/]+\/progress$/u.test(url.pathname) ? { current_run_id: '', revision: 0, progress: null, history: [], can_update: false } :
		init?.method === 'POST' && path === '/lumo/api/flows/launch-flow/run' ? { order: ['start'], outputs: { start: { source: 'lumo-ui-manual' } } } :
		init?.method === 'POST' && path === '/lumo/api/flows/launch-flow/runs/12/replay' ? { status: 'queued', replay_trigger_id: 13, already_queued: false } :
		path === '/lumo/api/flows/launch-flow/versions/1' ? { flow_id: 'launch-flow', version: 1, reviewer: 'reviewer-a', definition: { nodes: [{ id: 'start', operator: 'identity' }], edges: [] } } :
		path === '/lumo/api/flows/launch-flow/versions/2' ? { flow_id: 'launch-flow', version: 2, reviewer: 'reviewer-b', definition: { nodes: [{ id: 'start', operator: 'echo' }, { id: 'publish', operator: 'identity' }], edges: [{ from: 'start', to: 'publish' }] } } :
        init?.method === 'PUT' && path === '/lumo/api/projects/growth/automations/release-check' ? { automationId: 'release-check', projectId: 'growth', triggerKind: 'event', triggerSpec: 'release.ready', flowRef: 'launch-flow', enabled: false } :
			init?.method === 'PATCH' && path === '/lumo/api/agent-presets/contract-review' ? { id: 'contract-review', name: '合同复核 Agent', status: 'disabled', revision: 2 } :
			init?.method === 'POST' && path === '/lumo/api/agent-presets' ? { id: 'research-expert', name: '研究专家', description: '整理证据并给出结论', owner_user_id: 'palmer', status: 'active', version: '1.0.0', revision: 1, provider: 'openai', model_ref: 'gpt-5', connector_ids: [], knowledge_space_ids: [], max_concurrency: 1, max_budget_cents: 0, timeout_seconds: 3600, max_delegation_depth: 0 } :
        path === '/lumo/api/overview' ? overview :
			path === '/lumo/api/agent-presets' ? { agent_presets: [{ id: 'contract-review', name: '合同复核 Agent', owner_user_id: 'palmer', status: calls.includes('PATCH /lumo/api/agent-presets/contract-review') ? 'disabled' : 'active', version: '1.0.0', revision: calls.includes('PATCH /lumo/api/agent-presets/contract-review') ? 2 : 1, provider: 'openai', model_ref: 'gpt-5', connector_ids: ['crm'], knowledge_space_ids: ['legal'], max_concurrency: 2, max_budget_cents: 0, timeout_seconds: 3600, max_delegation_depth: 0 }] } :
			path === '/lumo/api/workers' ? { workers: [{ worker_id: 'agent:contract-review', worker_kind: 'agent', display_name: '合同复核 Agent', status: 'active', runtime_status: 'active', active_tasks: 1, max_concurrency: 2, load: .5, eligible: true }] } :
        path === '/lumo/api/projects/growth/automations' ? { automations: [{ automationId: 'release-check', projectId: 'growth', triggerKind: 'event', triggerSpec: 'release.ready', flowRef: 'launch-flow', enabled: true }] } :
        path === '/lumo/api/flows/launch-flow/runs' ? { runs: [{ id: 12, trigger_id: 8, automation_id: 'release-check', flow_id: 'launch-flow', flow_version: 2, status: 'failed', output_available: false, error: 'upstream unavailable', started_at: '2026-08-31T00:00:00Z', finished_at: '2026-08-31T00:00:01Z' }] } :
        path === '/lumo/api/skills/demos/upstream?skill=open-design' ? { available: true, gallery: { skill: 'open-design', title: 'OpenDesign 演示', source: 'https://github.com/nexu-io/open-design/blob/main/docs/i18n/README.zh-CN.md#演示', fetchedAt: '2026-09-03T00:00:00Z', collections: [
          { id: 'open-design:1', title: '原型——Web · 桌面 · 移动端', description: '默认输出面。', category: '原型——Web · 桌面 · 移动端', tags: [], cover: '/lumo/api/skills/demos/upstream/asset?url=a', pages: [
            { title: 'Web 原型', description: '带滚动条、KPI、图表的编辑类仪表盘。', url: '/lumo/api/skills/demos/upstream/asset?url=a' },
            { title: '移动端应用原型', description: '三屏游戏化流程。', url: '/lumo/api/skills/demos/upstream/asset?url=b' },
          ], downloads: [] },
          { id: 'open-design:2', title: '实时工件与仪表盘', description: '', category: '实时工件与仪表盘', tags: [], cover: '/lumo/api/skills/demos/upstream/asset?url=c', pages: [
            { title: '实时仪表盘', description: '可编辑的 KPI 大屏。', url: '/lumo/api/skills/demos/upstream/asset?url=c' },
          ], downloads: [] },
        ] } } :
        path === '/lumo/api/skills/demos/upstream?skill=ppt-master' ? { available: true, gallery: { skill: 'ppt-master', title: 'PPT Master 示例库', source: 'https://hugohe3.github.io/ppt-master-examples/', fetchedAt: '2026-09-03T00:00:00Z', collections: [
          { id: 'ppt169_pritzker_2026_quick', title: 'Pritzker 2026 (Quick)', description: '2026 普利兹克大师季 — 8 座新作深读', category: 'Architecture Editorial', tags: ['editorial', 'Architecture'], cover: '/lumo/api/skills/demos/upstream/asset?url=thumb', pages: [
            { title: 'cover', description: '2026 普利兹克奖大师季', url: '/lumo/api/skills/demos/upstream/asset?url=p1' },
            { title: 'timeline', description: '一年之内，八座大师新作接连揭幕', url: '/lumo/api/skills/demos/upstream/asset?url=p2' },
            { title: 'toc', description: '目录', url: '/lumo/api/skills/demos/upstream/asset?url=p3' },
          ], downloads: [{ label: '下载 PPTX', url: 'https://hugohe3.github.io/ppt-master-examples/examples/ppt169_pritzker_2026_quick/exports/pritzker_2026_quick.pptx' }] },
          { id: 'ppt169_swiss_grid_systems', title: 'Swiss Grid Systems', description: '瑞士网格', category: 'Swiss Editorial', tags: ['editorial'], cover: '/lumo/api/skills/demos/upstream/asset?url=thumb2', pages: [{ title: 'cover', description: '', url: '/lumo/api/skills/demos/upstream/asset?url=s1' }], downloads: [] },
        ] } } :
        path === '/lumo/api/skills/demos' ? { complete: true, demos: [
          { id: 'ppt-master:deck:中国电信', skill: 'ppt-master', title: '中国电信', summary: '克制的红灰品牌视觉', kind: 'image', url: '/lumo/api/skills/demos/asset?skill=ppt-master&path=templates%2Fdecks%2F%E4%B8%AD%E5%9B%BD%E7%94%B5%E4%BF%A1%2Ftemplates%2F01_cover.svg' },
          { id: 'archify:example:dataflow-product-analytics.html', skill: 'archify', title: 'dataflow product analytics', summary: '技能自带的 HTML 示例', kind: 'html', url: '/lumo/api/skills/demos/asset?skill=archify&path=examples%2Fdataflow-product-analytics.html' },
        ] } :
        path === '/lumo/api/skillhub/catalog' ? skillhubCatalog :
        path.startsWith('/lumo/api/skillhub/search') ? (path.includes('kind=pack')
          ? { kind: 'pack', q: '', category: '', source: 'seed', total: 1, page: 1, pageSize: 24, skills: [], packs: [skillhubCatalog.packs[0]!], plugins: [] }
          : { kind: 'skill', q: '', category: '', source: 'seed', total: 1, page: 1, pageSize: 24, skills: [skillhubCatalog.skills[0]!], packs: [], plugins: [] }) :
        init?.method === 'POST' && path === '/lumo/api/skillhub/install' ? { ...skillhubCatalog, installed: { skills: ['tencent-docs'], packs: ['automation-testing'], plugins: ['modlens'], commands: { 'skill:tencent-docs': ['docs-live'], 'pack:automation-testing': ['automation-testing'] } } } :
        path === '/lumo/api/skills' ? { complete: true, skills: [
          { name: 'open-design', description: '以产物优先的方式创建、完善、预览并导出真实设计产物。', whenToUse: '适用于原型、落地页、看板和视觉升级。', invocation: { modelInvocable: true, userInvocable: true }, source: 'bundled', provider: 'lumo-open-design' },
          { name: 'ppt-master', description: '从主题、文档或现有模板生成、编辑和增强原生可编辑 PPTX。', whenToUse: '适用于演示文稿生成、模板填充和原生 PPTX 编辑。', invocation: { modelInvocable: true, userInvocable: true }, source: 'bundled', provider: 'lumo-creative-skills' },
          { name: 'archify', description: '架构图与数据流的视觉化设计', invocation: { modelInvocable: true, userInvocable: true }, source: 'custom', provider: 'lumo-local-snapshot' },
        ] } :
        // 协作空间的五个读面。夹具刻意让每一种**会被图读出来的差别**各出现一次：
        // 一条员工上下游边、一个待审核、一个节点全离线的员工，以及一个有绑定与一个
        // 没绑定的智能体——它们分别对应图上四种不同的画法。夹具是测试的输入，
        // **不是实现的形状**：这些响应就是服务端五个面真实返回的子集。
        path === '/lumo/api/users' ? { users: [
          { id: 'emp-a', display_name: '陈晟', status: 'active' },
          { id: 'emp-b', display_name: '林悦', status: 'active' },
          { id: 'emp-c', display_name: '周宁', status: 'active' },
          { id: 'emp-d', display_name: '陆言', status: 'active' },
        ] } :
        // 待审核压过节点离线，所以这两种状态必须落在**不同的人**身上，否则夹具会
        // 只证明其中一条优先级——而这正是最容易写错的地方。
        path === '/lumo/api/desktop-nodes' ? { nodes: [
          { id: 'node-a', owner_user_id: 'emp-a', status: 'ONLINE' },
          { id: 'node-b', owner_user_id: 'emp-b', status: 'ONLINE' },
          { id: 'node-c1', owner_user_id: 'emp-c', status: 'OFFLINE' },
          { id: 'node-c2', owner_user_id: 'emp-c', status: 'REVOKED' },
          { id: 'node-d', owner_user_id: 'emp-d', status: 'ONLINE' },
        ] } :
        path === '/lumo/api/delegations' ? [
          { id: 'task-1', title: '秋季新品发布', state: 'RUNNING', assignee_user_id: 'emp-a' },
          { id: 'task-2', title: '产品方案与原型', state: 'RUNNING', assignee_user_id: 'emp-b', intent_contract: { parent_task_id: 'task-1' } },
          { id: 'task-3', title: '发布内容准备', state: 'QUEUED', assignee_user_id: 'emp-c', intent_contract: { parent_task_id: 'task-2' } },
          // 没有父任务：它不该产生边，但人要在图上。
          { id: 'task-4', title: '前端页面开发', state: 'QUEUED', business_state: 'VERIFYING', assignee_user_id: 'emp-d' },
          ...fixture.threadRows,
        ] :
        path === '/lumo/api/collaboration/teams' ? { teams: [{
          id: 'team-1', name: '秋季新品发布', topology: 'pipeline',
          members: [
            { name: '规划 Agent', role: 'planner', status: 'working', ownerUserId: 'emp-b' },
            { name: '没有归属的 Agent', status: 'idle' },
          ],
          tasks: [
            { id: 't1', subject: '拆解需求', status: 'completed', assignee: '规划 Agent', dependencies: [] },
            { id: 't2', subject: '出原型', status: 'pending', assignee: '规划 Agent', dependencies: ['t1'] },
          ],
          progress: { total: 2, pending: 1, active: 0, completed: 1, failed: 0, cancelled: 0, ready: [], blocked: ['t2'] },
        }] } :
        path === '/lumo/api/governance' ? governance :
        init?.method === 'POST' && path === '/lumo/api/registry/plan' ? { root: 'sha256:plan-root', scopes: ['project:read'], shape: { olap: false, graph: false, vector: false, object: false, gpu: false }, items: [{
          name: 'release-flow', version: '1.2.0', kind: 'Flow', publisher: 'lumo-platform', digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', scopes: ['project:read'],
        }] } :
		init?.method === 'PUT' && path === '/lumo/api/registry/rollouts/release-flow' ? { rollout: { channel: 'stable', name: 'release-flow', version: '1.2.0', percent: 100 }, source: 'desired_state' } :
		init?.method === 'PUT' && path === '/lumo/api/knowledge/sources/doc-ops' ? { source: { docId: 'doc-ops', realm: 'dev', space: 'operations', title: '连接器审批边界（修订）', sourceVersion: 5, embeddingModel: 'bge-m3', chunkCount: 1, updatedAt: '2026-09-01T00:00:00Z' }, state: 'synchronized' } :
		path === '/lumo/api/registry/rollouts/release-flow?node_id=cluster-a.dsh-0' ? { rollout: { channel: 'stable', name: 'release-flow', version: '1.2.0', previous_version: '1.1.0', percent: 100 }, selection: { node_id: 'cluster-a.dsh-0', version: '1.2.0', cohort: 'target' }, source: 'desired_state' } :
		path === '/lumo/api/registry/rollouts' ? { source: 'desired_state', channel: 'stable', items: [{ channel: 'stable', name: 'release-flow', version: '1.2.0', percent: 100, updated_at: '2026-09-01T00:00:00Z' }] } :
		path === '/lumo/api/registry/artifacts/release-flow' ? { items: [{ name: 'release-flow', version: '1.2.0', kind: 'Flow', publisher: 'lumo-platform', digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', scopes: ['project:read'], requires: { object: true }, deps: [], published_at: '2026-08-31T00:00:00Z' }, { name: 'release-flow', version: '1.1.0', kind: 'Flow', publisher: 'lumo-platform', digest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', scopes: ['project:read'], requires: { object: true }, deps: [], published_at: '2026-08-30T00:00:00Z' }] } :
        path === '/lumo/api/registry/installations?limit=100' ? { source: 'provisioner_reports', items: [{
          node_id: 'cluster-a.dsh-0', state: 'converged', root: 'release-flow@1.2.0', reported_at: '2026-08-31T00:00:00Z', shape: { olap: false, graph: false, vector: false, object: true, gpu: false }, installed: [{
            name: 'release-flow', version: '1.2.0', digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          }],
        }] } :
		path === '/lumo/api/registry/artifacts?limit=100' ? { source: 'registry_index', state: 'discoverable', items: [{
          name: 'release-flow', version: '1.2.0', kind: 'Flow', publisher: 'lumo-platform', digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          scopes: ['project:read'], requires: { object: true }, deps: [], published_at: '2026-08-31T00:00:00Z',
        }] } :
		path === '/lumo/api/knowledge/sources/doc-ops' ? { source: { doc: { docId: 'doc-ops', realm: 'dev', space: 'operations', title: '连接器审批边界', sourceVersion: 4, embeddingModel: 'bge-m3' }, chunks: [{ text: '连接器需要审批。', metadata: { owner: 'platform' } }] }, state: 'synchronized' } :
		path === '/lumo/api/knowledge/sources' ? { realm: 'dev', state: 'synchronized', sources: [{ docId: 'doc-ops', realm: 'dev', space: 'operations', title: '连接器审批边界', sourceVersion: 4, embeddingModel: 'bge-m3', chunkCount: 1, updatedAt: '2026-09-01T00:00:00Z' }] } :
        path === '/lumo/api/knowledge/library/folders' ? { folders: [] } :
        path === '/lumo/api/knowledge/library/files' ? { files: [] } :
        path === '/lumo/api/knowledge/query' ? { query: '审批', scope: 'published', hits: [{ docId: 'doc-ops', sourceVersion: 4, score: .92, text: '连接器需要审批。' }] } :
        path === '/auth/account' ? { mode: 'session', provider: 'lumo-governance', username: 'palmer', displayName: 'Palmer', userId: 'palmer', realm: 'dev', roles: ['operator'], department: 'platform', clientIp: '127.0.0.1', captchaMode: 'always' } :
        {}
      // 集群版服务端对 vault 知识源统一回 501（见 lumo-ui/src/index.ts 的 vault/status 分支），
      // 客户端吃 501 后按「无 vault 档」渲染来源目录；模拟它，否则走不了非 vault 分支。
      if (path === '/lumo/api/knowledge/vault/status') {
        return new Response(JSON.stringify({ error: 'vault 知识源未装配（集群版不适用）' }), { status: 501, headers: { 'content-type': 'application/json' } })
      }
      // 登录态的两条非 200 分支。401 是「这个部署有会话鉴权、当前浏览器没有会话」，
      // 404 是「这个部署根本没有会话鉴权」（单机版没挂 auth 代理）。
      if (path === '/auth/account' && fixture.accountStatus !== 200) {
        return new Response(JSON.stringify({ error: fixture.accountStatus === 401 ? 'authentication_required' : 'not_found' }), { status: fixture.accountStatus, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    }))
  })

  afterEach(() => { cleanup(); vi.unstubAllGlobals() })
  return fixture
}
