import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import { ICON_SYMBOLS } from '@deepseek-ai/dsh-client-ui-primitives'
import { DashboardSheet } from '../../src/client/project-dashboard.tsx'
import { ProjectPortfolio } from '../../src/client/project-portfolio.tsx'
import { ApiError } from '../../src/client/api.ts'
import { blankNode, newPlan, type Plan } from '../../src/client/project-plan.ts'
import { RoleRoomCreate } from '../../src/client/role-room-create.tsx'
import { scopeKey } from '../../src/client/acp-session-state.ts'
import '../../src/client/role-room.css'
import '../../src/client/agent-workbench.css'
import '../../src/client/agent-chat.css'
import '../../src/client/workbench-pages.css'
import '../../src/client/workbench-styles.ts'

const ns = 'http://www.w3.org/2000/svg'
const sprite = document.createElementNS(ns, 'svg')
sprite.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden'
for (const [id, markup] of Object.entries(ICON_SYMBOLS)) {
  const artwork = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement
  const symbol = document.createElementNS(ns, 'symbol')
  symbol.id = id
  symbol.setAttribute('viewBox', artwork.getAttribute('viewBox') ?? '0 0 16 16')
  symbol.append(...Array.from(artwork.childNodes, child => document.importNode(child, true)))
  sprite.append(symbol)
}
document.body.prepend(sprite)

const actor = { realm: 'demo', userId: 'lead' }
const project = { id: 'release', name: '跨团队协作 · 版本交付', status: 'active', realm: actor.realm }
const updated = '2026-12-15T10:00:00Z'
const budget = { projectId: project.id, unit: 'tokens', total: 50000, remaining: 500, softLimit: 2500, overdraft: 0, state: 'soft', revision: 1 }
const members = [{ userId: 'lead', role: 'owner' }, { userId: 'engineer', role: 'editor' }, { userId: 'reviewer', role: 'editor' }]
const receipt = (task: string, run: string, approved = false) => {
  const contract_digest = 'b'.repeat(64), manifest_digest = 'c'.repeat(64)
  return {
    contract_digest, manifest_digest,
    contract: { realm: actor.realm, task_id: task, run_id: run, responsible_user_id: 'engineer', reviewer_user_id: 'reviewer' },
    manifest: { contract_digest, artifacts: [{ name: '测试结果', sha256: 'a'.repeat(64) }] },
    ...(approved ? { review: { reviewer_user_id: 'reviewer', contract_digest, manifest_digest, verdict: 'approve' } } : {}),
  }
}
const plan: Plan = {
  id: 'example', project: project.id, owner: actor.userId, revision: 1, active: false, updated, room: '', source: 'demo',
  spec: { ...newPlan(), title: '搜索功能发布', reviewer: 'reviewer', nodes: ['搜索接口','搜索页面','跨节点联调'].map((title, i) => ({
    ...blankNode(['A','B','C'][i]!), title, instruction: `实现${title}，交付测试报告`, criteria: ['集成测试通过'],
    days: i + 1, milestone: '版本发布', depends: i === 2 ? ['A','B'] : [], due: '2026-12-20',
  })) },
  bindings: {
    A: { task: 'api', attempt: 1, state: 'COMPLETED', business: 'DONE', worker: 'engineer', node: 'node-01', cost: 2, updated },
    B: { task: 'ui', attempt: 2, state: 'COMPLETED', business: 'IN_REVIEW', worker: 'agent:design', node: 'node-02', updated: '2026-12-15T11:00:00Z' },
  },
}
const projects = [project, { ...project, id: 'mobile', name: '移动端改版' }, { ...project, id: 'payments', name: '支付接入' }]
const plans: Plan[] = [plan, ...projects.slice(1).map((p, i) => ({
  ...plan, id: `plan-${p.id}`, project: p.id, active: true,
  spec: { ...newPlan(), title: i ? '收银台上线' : '导航体验升级', nodes: [{ ...plan.spec.nodes[0]!,
    title: i ? '支付结果页' : '导航样式', priority: i ? 9 : 3, instruction: i ? '核对交易结果与回执状态' : '适配窄屏导航' }] },
  bindings: { A: { task: p.id, state: i ? 'QUEUED' : 'RUNNING', attempt: 1, worker: 'agent:design', updated } },
}))]
const events = [
  { key: 'a:review', task: 'ui', kind: 'submit_review', state: 'IN_REVIEW', actor: 'lead', at: '2026-12-15T11:00:00Z' },
  { key: 'a:result', task: 'ui', kind: 'execution_result', state: 'COMPLETED', run: 'r2', attempt: 2, node: 'node-02', actor: 'agent:design', at: '2026-12-15T10:55:00Z' },
  { key: 'a:retry', task: 'ui', kind: 'reassigned', run: 'r2', attempt: 2, node: 'node-02', actor: 'lead', at: '2026-12-15T10:32:00Z' },
  { key: 'a:failed', task: 'ui', kind: 'execution_result', state: 'FAILED', run: 'r1', attempt: 1, node: 'node-01', actor: 'agent:design', at: '2026-12-15T10:28:00Z' },
  { key: 'a:blocked', task: 'ui', kind: 'progress_updated', percent: 70, state: 'blocked', run: 'r1', attempt: 1, node: 'node-01', actor: 'agent:design', at: '2026-12-15T10:26:00Z' },
  { key: 'a:accepted', task: 'api', kind: 'complete', state: 'DONE', actor: 'reviewer', at: updated },
  { key: 'v:1', kind: 'revision', revision: 1, reason: '创建计划', actor: 'lead', at: '2026-12-15T09:00:00Z' },
]
async function fixture<T>(path: string, init?: RequestInit): Promise<T> {
  const url = new URL(path, 'https://offline.invalid'), params = url.searchParams
  const current = projects.find(p => url.pathname.startsWith(`/lumo/api/projects/${p.id}/`)) ?? project
  if (path.endsWith('/plans?defaults=1')) return { project: current.id, user: actor.userId, realm: actor.realm,
    defaults: { worker: 'engineer', reviewer: 'reviewer', revision: 1, reminder_hours: 24 } } as T
  if (init?.method === 'POST' && path.endsWith('/plans') && JSON.parse(String(init.body)).action === 'preview') {
    return { realm: actor.realm, user: actor.userId, project: current.id, candidates: [
      { worker_id: 'user:engineer', display_name: '接口开发', active_tasks: 1, eligible: true, reason: '' },
      { worker_id: 'agent:design', display_name: '页面开发', active_tasks: 2, eligible: false, reason: '等待容量释放' },
    ] } as T
  }
  if (init?.method && init.method !== 'GET') throw Error('离线预览只读')
  if (url.pathname.endsWith('/plans') && params.has('manager')) {
    const selected = params.get('manager'), history = selected?.startsWith('weekly:')
    return { realm:actor.realm, user:actor.userId, project:current.id, role:'owner', selected,
      watch:{ settings:{ revision:2, enabled:true, daily:true, weekly:true, minutes:60, hour_utc:9, weekday:5, escalate_hours:4 }, checked:updated, next:'2026-12-15T11:00:00Z' },
      reports:['daily:2026-12-15','weekly:2026-12-11'], generated:history?'2026-12-11T09:00:00Z':updated,
      summary:{ total:2, active:history?1:0, accepted:1, review:history?0:1,changed:2,escalated:history?0:1,
        risks:[{ task:'ui',title:'搜索页面',reason:history?'blocked':'stale',since: history?'2026-12-11T08:31:00Z':'2026-12-15T04:00:00Z',escalated:!history }] },
    } as T
  }
  if (url.pathname.endsWith('/plans')) {
    const p = plans.find(item => item.project === current.id)!
    const recent = p === plan ? events : [{ key: 'r:1', task: p.project, run: `run-${p.project}`, attempt: 1, kind: 'run_created', at: updated, actor: 'agent:design' }]
    const older = params.has('before'), unchanged = params.has('known') && params.has('after')
    const activity = older ? { mode: 'older', events: recent.slice(5), added: 0 }
      : unchanged ? { mode: 'delta', head: 'sample', events: [], added: 0 }
        : { mode: 'latest', head: 'sample', events: recent.slice(0, 5), added: 0, ...(recent.length > 5 ? { older: 'earlier' } : {}) }
    return { ...actor, user: actor.userId, role: 'owner', project: current.id, more: false, plans: [p], snapshot: 'f'.repeat(64),
      history: [{ revision: 1, reason: '创建计划', author: actor.userId, at: updated, spec: p.spec }], ...(params.has('events') ? { activity } : {}) } as T
  }
  for (const p of plans.slice(1)) {
    if (url.pathname === `/lumo/api/delegations/${p.project}`) return { id: p.project, title: p.spec.nodes[0]!.title, project_id: p.project, state: p.bindings.A!.state } as T
    if (url.pathname === `/lumo/api/tasks/${p.project}/runs`) return { runs: [{ id: `run-${p.project}`, attempt: 1, state: p.bindings.A!.state, worker_id: 'agent:design' }] } as T
    if (url.pathname === `/lumo/api/tasks/${p.project}/audit`) return { events: [] } as T
    if (url.pathname === `/lumo/api/tasks/${p.project}/runs/run-${p.project}/artifacts`) return { artifacts: [] } as T
    if (url.pathname.startsWith(`/lumo/api/tasks/${p.project}/runs/run-${p.project}/`)) throw new ApiError(404, {}, '尚无交付记录')
    if (url.pathname === `/lumo/api/projects/${p.project}`) return { project: projects.find(item => item.id === p.project) } as T
  }
  if (url.pathname.endsWith('/budget')) return { ...budget, projectId: current.id } as T
  if (url.pathname.endsWith('/memories')) return { memories: [], next_cursor: '' } as T
  const values: Record<string, unknown> = {
    '/lumo/api/projects/release': { project },
    '/lumo/api/projects/directory': { viewer: actor, projects: projects.map(p => ({ ...p, yourRole: 'owner' })), hasMore: false, total: projects.length, offset: 0 },
    '/lumo/api/capabilities': { clusterReady: true },
    '/lumo/api/delegations/ui': { id: 'ui', title: '页面实现', state: 'COMPLETED', business_state: 'IN_REVIEW', project_id: project.id },
    '/lumo/api/tasks/ui/runs': { runs: [{ id: 'r2', attempt: 2, state: 'COMPLETED', assigned_node_id: 'node-02' }, { id: 'r1', attempt: 1, state: 'FAILED', assigned_node_id: 'node-01' }] },
    '/lumo/api/tasks/ui/runs/r2/result': { run_id: 'r2', summary: '页面测试通过' },
    '/lumo/api/tasks/ui/runs/r1/result': { run_id: 'r1', summary: '首次执行中断' },
    '/lumo/api/tasks/ui/runs/r2/artifacts': { artifacts: [{ id: 'report', name: '测试结果', sha256: 'a'.repeat(64) }] },
    '/lumo/api/tasks/ui/runs/r1/artifacts': { artifacts: [] },
    '/lumo/api/tasks/ui/runs/r2/trusted-delivery': receipt('ui', 'r2'),
    '/lumo/api/tasks/ui/runs/r1/trusted-delivery': { ...receipt('ui', 'r1'), manifest: undefined },
    '/lumo/api/tasks/ui/audit': { events: [{ event: '重新派单', actor: actor.userId, created_at: updated }] },
    '/lumo/api/delegations/api': { id: 'api', title: '接口实现', state: 'COMPLETED', business_state: 'DONE', project_id: project.id },
    '/lumo/api/tasks/api/runs': { runs: [{ id: 'r3', attempt: 1, state: 'COMPLETED', assigned_node_id: 'node-01' }] },
    '/lumo/api/tasks/api/runs/r3/result': { run_id: 'r3', summary: '接口测试通过' },
    '/lumo/api/tasks/api/runs/r3/artifacts': { artifacts: [{ id: 'api-report', name: '测试结果', sha256: 'a'.repeat(64) }] },
    '/lumo/api/tasks/api/runs/r3/trusted-delivery': receipt('api', 'r3', true),
    '/lumo/api/tasks/api/audit': { events: [{ event: '验收通过', actor: 'reviewer', created_at: updated }] },
    '/lumo/api/users': { users: [] },
  }
  const key = path.split('?')[0]!
  if (!(key in values)) throw Error(`离线预览未包含 ${key}`)
  return values[key] as T
}

function Preview() {
  const [id, setID] = useState(project.id), [target, setTarget] = useState<{ plan: string; node: string }>()
  const selected = projects.find(item => item.id === id)
  return <>
    <main className="lumo-surface"><div className="pm-line"><strong>项目管理</strong><small>离线样例 · 只读</small></div>
      <ProjectPortfolio actor={actor} request={fixture} open={(value, plan, node) => { setTarget(plan && node ? { plan, node } : undefined); setID(value) }} />
    </main>
    {selected ? <DashboardSheet key={id} data={{ project: selected, yourRole: 'owner', members, usage: [{ costUsd: 2 }], budget }}
      request={fixture} clusterReady workActor={actor} target={target} close={() => setID('')}
      lifecycle={async () => { throw Error('离线预览只读') }} refresh={async () => {}} /> : null}
  </>
}
const engines = [ ['codex','Codex'], ['claude-code','Claude Code'], ['gemini','Gemini CLI'] ].map(([id,label]) => ({
  id: id!, label: label!, protocol:'acp', available:true, adapterCapabilities:{ codeEdit:true, webSearch:true, embeddedContext:true },
}))
function GroupPreview() {
  const [notice, setNotice] = useState('')
  return <main className="lumo-chat-main is-settings"><div className="lumo-creation-page lumo-role-page">
    {notice ? <p role="status">{notice}</p> : null}
    <RoleRoomCreate identity={scopeKey(actor)} engines={engines} recentProjects={['/workspace/release','/workspace/mobile-client-with-a-long-directory-name']} busy={false}
      create={async () => { setNotice('离线预览，未创建群组。'); return false }} />
  </div></main>
}

// This entry runs only in the standalone offline fixture. Never forward a request to the host.
window.fetch = async (input, init) => {
  const path = String(input)
  if (path === '/lumo/api/acp/rooms/scenario-skills') return Response.json({ identity:actor, skills:[], complete:true })
  if (path === '/lumo/api/acp/agents' && !init?.method) return Response.json({ identity:actor, agents:[] })
  if (/^\/lumo\/api\/acp\/engines\/[\w-]+\/models$/u.test(path)) return Response.json({ identity:actor, models:{
    currentModelId:'fast', availableModels:[{ id:'fast',name:'快速模型' }, { id:'extended-context-model-for-cross-team-projects',name:'长上下文模型' }],
  } })
  return Response.json({error:'离线预览只读'}, {status:403})
}
const group = document.body.dataset.preview === 'group'
const theme = document.getElementById('theme')!
theme.addEventListener('click', () => {
  const dark = document.body.toggleAttribute('data-ds-dark-theme')
  theme.setAttribute('aria-pressed', String(dark))
})
createRoot(document.getElementById('root')!).render(group ? <GroupPreview /> : <Preview />)
