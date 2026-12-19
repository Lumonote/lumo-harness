import type { NativeConversationBridge } from './conversation-bridge.ts'
import { localizedTaskState } from './task-labels.ts'
import { OrganizationManagement, type DirectoryUser } from './organization-management.tsx'
export { OrganizationManagement }
import type { CreativeSeed } from './creative-surfaces.tsx'
import { lazySurface } from './lazy-surface.tsx'
import { visiblePoll } from './visible-poll.ts'
import { DiffReviewPanel } from './diff-review-panel.tsx'
import { consumeCreativeConversation } from './creative-handoff.ts'
import { selectCurrentProject } from './project-selection.ts'
import { prepareSkillConversation, consumeSkillConversation } from './skill-conversation.ts'
import { SidebarNavigation } from './sidebar-navigation.tsx'
import { installNativeWorkbench } from './native-workbench.tsx'
import { installAgentProjectServices, type AgentProjectServices } from './agent-project-picker.tsx'
import { installEnvironmentConnection, type EnvironmentConnection } from './environment-connection.ts'
import { EnvironmentEntry } from './environment-panel.tsx'
import { localizedSkillName, localizedProvider, localizedSource, localizedSkillKind, localizedVisibility, localizedSkillDescription, localizedSkillWhenToUse, type RuntimeSkill } from './skill-labels.ts'
import type { Surface, ServiceState, DeploymentState, Row, Overview, AuthAccount } from './surface-types.ts'
import { ApiError, api, optionalApi, type OptionalApiResult } from './api.ts'
import { surfaceMeta, availableSurfaces, navigationSurfaces, OPEN_EVENT, CLOSE_EVENT, querySurface, setQuerySurface, openSurface, allowWorkbenchNavigation } from './surface-navigation.ts'
import { Glyph, WorkbenchRail, BusyButton, ConfirmButton, SpotlightCard, ClickSpark, Section, Empty, Notice, formatSync, WorkspaceHero, Metric } from './surface-shell.tsx'
import { useFocusTrap } from './focus-trap.ts'
import { AsksPanel } from './asks-panel.tsx'
import { SkillHubLifecyclePanel } from './skillhub-lifecycle-panel.tsx'
import { LocalManagementPanel } from './local-management-panel.tsx'
import { SettingsManagement } from './settings-management.tsx'
import { RunTreePanel, runTreeEnabled } from './run-tree-panel.tsx'
import { AcpSessionSection } from './acp-session-panel.tsx'
export { KnowledgeSurface }
const RoleRoomSurface = lazySurface(() => import('./role-room-surface.tsx').then(m => m.RoleRoomSurface))
const ComputerUsePanel = lazySurface(() => import('./computer-use-panel.tsx').then(m => m.ComputerUsePanel))
const AccountSurface = lazySurface(() => import('./account-surface.tsx').then(m => m.AccountSurface))
const MarketSurface = lazySurface(() => import('./market-surface.tsx').then(m => m.MarketSurface))
const CollaborationSurface = lazySurface(() => import('./collaboration-surface.tsx').then(m => m.CollaborationSurface))
const PresentationSurface = lazySurface(() => import('./creative-surfaces.tsx').then(m => m.PresentationSurface))
const OpenDesignSurface = lazySurface(() => import('./creative-surfaces.tsx').then(m => m.OpenDesignSurface))
const KnowledgeSurface = lazySurface(() => import('./knowledge-surface.tsx').then(m => m.KnowledgeSurface))
import {
  useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore,
  type CSSProperties, type FormEvent, type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
// ctx.slots 的 Context 增强随上游 be531688f3（移除 Runtime）搬到了 ui-renderer。
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import {
  getThemeRegistryState,
  LUMO_DEFAULT_THEME,
  LUMO_THEME_IDENTITY,
  installLumoThemes,
  subscribeThemeRegistry,
  type LumoThemeId,
  type ThemeRegistryState,
} from './themes.ts'
import './workbench-styles.ts'
// 侧边栏登录态的映射规则（纯函数，见该文件头）：三条分支的区别就是它的全部内容。
import { resolveSidebarIdentity, type SidebarIdentity } from './sidebar-identity.ts'
import { ClusterNodesPanel, SchedulerClustersPanel, SkillAccessPanel, ConnectorManifestPanel, ConnectorAccountPanel, AgentPresetEditor, FlowManagementPanel, TaskIntentContractPanel, TaskCollaboratorsPanel, TaskCollaborationPanel, TaskEvidencePanel, SessionControlPanel, type AgentPreset, type TaskIntentFacts, type TaskIntentContract, type TaskScoreBreakdown, type TaskResultFacts, type TaskCollaborationFacts } from './cluster-panels.tsx'
import { downloadFile } from './download-file.ts'
import { AgentOutputProfileField, TEXT_OUTPUT_PROFILE, agentOutputProfileError, agentOutputProfileLabel, useClusterCapabilities } from './cluster-panels.tsx'
import { ModelOperationsPanel } from './model-operations-panel.tsx'
import { TeamQualityPanel } from './team-quality-panel.tsx'
import { ConnectorRecoveryPanel } from './connector-recovery-panel.tsx'
import { TokenUsagePanel } from './token-usage-panel.tsx'
import { ProjectDirectoryPanel } from './project-directory-panel.tsx'
import { ProjectPortfolio } from './project-portfolio.tsx'
import { DashboardSheet, type Dashboard } from './project-dashboard.tsx'
export { DashboardSheet }
import { WorkforceProgressPanel, TaskProgressPanel } from './workforce-progress-panel.tsx'
import { AutomationManagementPanel } from './automation-management-panel.tsx'
import { DailyBrief } from './daily-brief.tsx'
import { PersonalInboxPanel } from './personal-inbox-panel.tsx'
import { OPERATIONS_TARGET_EVENT, PROJECTS_CHANGED_EVENT, takeOperationsTarget, type OperationsArea } from './operations-navigation.ts'
import { RunReviewPanel, type ReviewActor } from './run-review-panel.tsx'
import { RecoveryWorkflowPanel } from './recovery-workflow-panel.tsx'
import { FlowRunsPanel, flowVersionChanges, type FlowDefinition } from './flow-runs-panel.tsx'
import { StorageQuotaPanel } from './storage-quota-panel.tsx'
import { installDesktopPetBridge, registerDesktopPetSurface, type DesktopPetServices } from './desktop-pet.ts'
import { DesktopPetTasks } from './desktop-pet-tasks.tsx'
import { installComputerUseServices, type ComputerUseClientServices } from './computer-use-services.ts'
import { installAnchoredOverlayFallback } from './anchored-overlays.ts'

// A desktop WebView can evaluate more than one copy of this bundle while the
// native shell is recovering from a loader replay. Keep the root-scoped mount
// ledger on globalThis so separate bundle instances still share it.
const LUMO_CLIENT_ROOTS = Symbol.for('@lumo/dsh-platform-ui/client-roots')

function activeClientRoots(): WeakSet<object> {
  const shared = globalThis as typeof globalThis & { [LUMO_CLIENT_ROOTS]?: WeakSet<object> }
  return shared[LUMO_CLIENT_ROOTS] ??= new WeakSet<object>()
}

// The bridge only reads the draft; submission state and admission belong to
// the upstream input actions. Derive the consumed field from the slot contract.
type ConversationInputState = Pick<ComposerDockProps['input'], 'draft'>

interface ConversationInputActions {
  setDraft(text: string): void
  submit(): void
}

type OverlayProps = PropsRuntime<'shell.overlay'>
type ComposerDockProps = PropsRuntime<'conversation.input.dock'>

interface FlowVersionSnapshot { flow_id: string; version: number; reviewer: string; definition: FlowDefinition }
interface FlowVersionDiff { flow: Row; previous: FlowVersionSnapshot; current: FlowVersionSnapshot }
interface Placement { task_id?: string; realm?: string; node_id?: string; attempt?: number; state?: string; fencing_token?: number; preemption_requested_task_id?: string }
interface DelegationCandidate { user_id: string; worker_id: string; worker_kind?: 'human' | 'agent'; agent_ref?: string; display_name: string; department_id?: string; tags: string[]; skills: string[]; matched_tags: string[]; matched_skills: string[]; score: number; confidence_band?: 'AUTO' | 'SUGGESTED' | 'MANUAL'; score_breakdown?: Record<string, unknown>; score_weights?: Record<string, number>; active_tasks: number; eligible: boolean; rationale: string[] }
interface DelegationPreview { title?: string; intent: string; project_id?: string; required_tags: string[]; required_skills: string[]; intent_terms: string[]; inferred_tags: string[]; inferred_skills: string[]; candidates: DelegationCandidate[] }
interface DelegatedTask { id: string; title: string; intent: string; project_id?: string; requester_user_id: string; assignee_user_id: string; assignee_worker_id?: string; worker_id?: string; worker_kind?: 'human' | 'agent'; assignee_name?: string; business_state?: string; confidence_band?: 'AUTO' | 'SUGGESTED' | 'MANUAL'; state: string; match_score: number; selected_skills: string[]; scheduler_task_id?: string; assigned_node_id?: string; last_error?: string; created_at: string; updated_at: string
  // 治理面的任务读面本来就返回这些列；之前只是没在这里声明，于是运维面
  // 看得见任务却看不见它当初承诺了什么。全部可选：老数据行可能没有契约。
  required_tags?: string[]; required_skills?: string[]; inferred_tags?: string[]; inferred_skills?: string[]; rationale?: string[]
  intent_contract?: TaskIntentContract; score_breakdown?: TaskScoreBreakdown; score_weights?: Record<string, number>; schedule?: unknown
}
interface DelegationCreated { task?: DelegatedTask; run?: { id: string; state: string; worker_id: string; attempt: number }; id?: string; title?: string; state?: string }
interface TaskRun { id: string; attempt: number; worker_id: string; session_ref?: string; scheduler_task_id?: string; assigned_node_id?: string; state: string; failure_kind?: string; last_error?: string; started_at?: string; ended_at?: string; created_at: string }
interface TaskAuditEvent { id: string; event: string; actor: string; detail: Record<string, unknown>; created_at: string }
interface PermissionDecision { allowed: boolean; action: string; reason: string; matched_policies: string[] }
interface WorkerProfile { worker_id: string; worker_kind: 'human' | 'agent'; display_name: string; status: string; runtime_status?: string; runtime_updated_at?: string; active_tasks: number; load: number; max_concurrency: number; eligible: boolean }
type AssignmentMode = 'auto' | 'manual'

interface ConnectorApproval {
  id: string; requester_user_id: string; project_id?: string; connector_id: string; connector_version: number; operation: string
  status: 'pending' | 'approved' | 'rejected' | 'consumed' | 'expired'; approver_user_id?: string; created_at: string; expires_at: string
}
interface ConnectorApprovals { approvals: ConnectorApproval[] }

interface ProbeResult { status?: number; url?: string; durationMs?: number; redacted?: boolean; contentType?: string; body?: unknown; headers?: Record<string, string>; encoding?: string; execution?: { id: string; state: string } }

/** 单机版 vault 知识源运行态（/lumo/api/knowledge/vault/status；未装配=集群版） */

interface SkillSnapshot { complete: boolean; skills: RuntimeSkill[]; error?: string }
interface SkillHubSkill { id: string; name: string; tag: string; description: string; rating: number; downloads: number; source: string; verified: boolean; command: string; apiKey: boolean; icon?: string; publisher?: string; tags?: string[]; homepage?: string }
interface SkillHubPack { id: string; name: string; role: string; category: string; description: string; skills: number; source: string; command?: string; icon?: string }
interface SkillHubPlugin { id: string; name: string; category: string; description: string; stars: number; forks: number; source: string; installable: boolean; repo: string; icon?: string; homepage?: string }
interface SkillHubInstalls { skills: string[]; packs: string[]; plugins: string[]; commands?: Record<string, string[]> }
interface SkillHubCatalog { source: 'skillhub' | 'cache' | 'seed'; generatedAt: string; counts: { skills: number; packs: number; plugins: number }; categories?: { skills: string[]; packs: string[]; plugins: string[] }; skills: SkillHubSkill[]; packs: SkillHubPack[]; plugins: SkillHubPlugin[]; installed: SkillHubInstalls; notice?: string; canInstall?: boolean }
interface SkillHubSearchResult { kind: SkillHubKind; q: string; category: string; source: 'skillhub' | 'cache' | 'seed'; total: number; page: number; pageSize: number; skills: SkillHubSkill[]; packs: SkillHubPack[]; plugins: SkillHubPlugin[] }
type SkillHubTab = '专家' | '技能'
type SkillHubKind = 'skill' | 'pack' | 'plugin'
interface GovernedSkill { id: string; realm: string; name: string; description?: string; kind: 'prompt' | 'workflow' | 'tool' | 'connector'; visibility: string; current_version: string; published_version?: string; published_digest?: string; published_by?: string; published_at?: string; created_by: string }
interface GovernedSkillVersion { realm: string; skill_id: string; version: string; content: string; digest: string; created_by: string; created_at: string }
interface UpstreamResult { ok: boolean; status: number; data?: unknown; error?: string }
interface GovernanceSnapshot { local?: boolean; features: UpstreamResult; departments: UpstreamResult; roles: UpstreamResult; catalog: UpstreamResult; effective: UpstreamResult; permissions: UpstreamResult }

const emptyOverview: Overview = { generatedAt: '', deployment: { mode: 'standalone', label: '服务器单例', storage: 'postgres', middleware: [], distributed: false, desktop: false, clusterReady: false, clusterOnly: false }, services: {}, cluster: { nodes: [] }, projects: [], flows: [], connectors: [], plugins: [] }

function localizedServiceName(name: string): string {
  return ({
    scheduler: '调度服务',
    projects: '项目服务',
    flows: '流程服务',
    connector: '连接器网关',
    governance: '治理服务',
    registry: '制品注册服务',
    'session-control': '会话控制服务',
    'llm-gateway': '模型网关',
    'usage-ledger': '计量台账服务',
    'edge-gateway': '边缘网关',
    'terminal-gateway': '终端网关',
  } as Record<string, string>)[name] ?? '平台服务'
}

function localizedServiceHealth(service: ServiceState): string {
  if (service.ok) return '进程探活正常'
  if (service.error === 'upstream_not_configured') return '未配置'
  if (service.status === 0) return '探测失败'
  return `HTTP ${service.status}`
}


// Cancellation is an execution-state safety signal and must not be hidden by
// the independently tracked business state (for example, ASSIGNED).
function localizedTaskDisplayState(task: DelegatedTask): string {
  return localizedTaskState(task.state === 'CANCELLING' ? task.state : task.business_state ?? task.state)
}

// A feature may be unavailable in a deployment, but its failure must never be
// rendered as an indistinguishable empty list. Callers choose a fallback data
// shape while retaining the actual reason for an explicit UI state.

/**
 * 协作空间里的「描述目标」把文字交给**「项目」那一个委派流程**，而不是自己再建一条创建路径。
 *
 * 委派创建在那边已经完整：标题/意图/项目/标签/技能/集群/节点能力/优先级/驻留 → 候选人排序
 * 预览 → 自动或手动分发。在这里重写一份，就会有两个必须就创建体保持一致的调用点——
 * 而它们迟早会分叉，症状是「同一句话在两个入口分发结果不同」。
 *
 * 用模块级变量而不是事件载荷：`OPEN_EVENT` 的 detail 契约是 `Surface`，有两处监听，
 * 为一次跳转改它不划算。值在被读取时**立即清空**，所以它不会变成隐藏状态——
 * 下一次进入「项目」不会莫名其妙地又填上上一次的目标。
 */
let pendingDelegationGoal = ''
function handOffDelegationGoal(goal: string, surface: Surface): void {
  pendingDelegationGoal = goal
  openSurface(surface)
}
function takeDelegationGoal(): string {
  const goal = pendingDelegationGoal
  pendingDelegationGoal = ''
  return goal
}

/**
 * 侧边栏底部的登录态。四种结局必须分开，不能都渲染成一句「未登录」：
 *
 * - `signed-in` —— 有会话，显示名 + realm/角色，点开用户中心（退出登录在那里）；
 * - `anonymous` —— **这个部署有会话鉴权，而当前浏览器没有会话**（`/auth/account` 回 401）。
 *   显示「未登录」，点击去登录页；
 * - `unavailable` —— 404 / 网络失败 / 单机版根本没挂 auth 代理。那种装配里没有「登录」
 *   这回事，摆一个「未登录」是在陈述一个不存在的问题，所以**什么都不渲染**；
 * - `loading` —— 一次请求那么长的空窗。同样不渲染：用骨架屏去填它只会让侧边栏先闪一下。
 *
 * 三条映射规则本身在 `sidebar-identity.ts`（纯函数，node 环境的 spec 钉得住），
 * 这里只负责发请求、把结局交给它、并把结论画出来。
 */
type SidebarIdentityState = SidebarIdentity | { state: 'loading' }

async function readSidebarIdentity(): Promise<SidebarIdentityState> {
  try {
    const body = await api<unknown>('/auth/account', { headers: { 'X-Lumo-Auth-Request': '1' } })
    return resolveSidebarIdentity({ ok: true, body })
  } catch (reason) {
    return resolveSidebarIdentity({ ok: false, status: reason instanceof ApiError ? reason.status : undefined })
  }
}

/**
 * 侧边栏底部的登录态。挂在 `sidebar.footer.action` 槽上——外壳把 footer 动作排在「设置」
 * 之上、两种栏宽都渲染。不塞进 `sidebar.navigation`：那个槽装的是工作区入口，身份不是工作区。
 */
function SidebarIdentityChip({ wide }: { wide: boolean }) {
  const [identity, setIdentity] = useState<SidebarIdentityState>({ state: 'loading' })
  useEffect(() => {
    let active = true
    void readSidebarIdentity().then(next => { if (active) setIdentity(next) })
    return () => { active = false }
  }, [])
  if (identity.state === 'loading' || identity.state === 'unavailable') return null
  if (identity.state === 'anonymous') {
    return <button type="button" className="lumo-sidebar-identity anonymous" aria-label="未登录，前往登录" onClick={() => location.assign('/auth/login')}>
      <span className="lumo-sidebar-identity-mark" aria-hidden="true"><Glyph surface="account" /></span>
      {wide ? <span className="lumo-sidebar-identity-text"><b>未登录</b><small>点击前往登录</small></span> : null}
    </button>
  }
  const label = identity.facts === '' ? identity.name : `${identity.name}（${identity.facts}）`
  return <button type="button" className="lumo-sidebar-identity" aria-label={`当前登录身份：${label}，打开用户中心`} onClick={() => openSurface('account')}>
    {/* 首字母字位而不是头像图：这一列里没有真实头像可用，而一个画出来的占位头像
        会被读成「有头像只是没加载出来」。字位说的是「这是一个人」。 */}
    <span className="lumo-sidebar-identity-mark" aria-hidden="true">{identity.name.slice(0, 1)}</span>
    {wide ? <span className="lumo-sidebar-identity-text">
      <b>{identity.name}</b>
      <small>{identity.facts === '' ? '已登录' : identity.facts}</small>
    </span> : null}
  </button>
}


let nativeConversationBridge: NativeConversationBridge | null = null
const nativeConversationBridges = new Set<NativeConversationBridge>()
const nativeConversationListeners = new Set<() => void>()

function publishNativeConversationBridge(next: NativeConversationBridge | null): void {
  nativeConversationBridge = next
  nativeConversationListeners.forEach(listener => listener())
}

function useNativeConversationBridge(): NativeConversationBridge | null {
  return useSyncExternalStore(
    listener => { nativeConversationListeners.add(listener); return () => { nativeConversationListeners.delete(listener) } },
    () => nativeConversationBridge,
    () => null,
  )
}

function NativeConversationBridgeMount({ input, inputActions, sessionId }: { sessionId?: string | undefined; input: ConversationInputState | undefined; inputActions: ConversationInputActions | undefined }) {
  const [handoffError, setHandoffError] = useState('')
  const draft = useRef('')
  draft.current = input?.draft ?? ''
  useEffect(() => {
    if (inputActions === undefined) return
    const bridge: NativeConversationBridge = { sessionId, getDraft: () => draft.current, setDraft: text => inputActions.setDraft(text), submit: () => inputActions.submit() }
    consumeSkillConversation(bridge)
    void consumeCreativeConversation(bridge).catch(error => setHandoffError(error instanceof Error ? error.message : String(error)))
    nativeConversationBridges.add(bridge)
    publishNativeConversationBridge(bridge)
    return () => {
      nativeConversationBridges.delete(bridge)
      if (nativeConversationBridge === bridge) publishNativeConversationBridge([...nativeConversationBridges].at(-1) ?? null)
    }
  }, [inputActions, sessionId])
  return handoffError ? <Notice error>{handoffError}</Notice> : null
}

/** Lumo 创作命令：在原生 `/` 菜单里登记，回车后打开对应工作台，命令后的文字作为创作意图。 */
const lumoCreativeCommands = [
  { name: 'design', label: '开放设计', description: '打开开放设计工作台，用原生 open-design 技能生成设计产物', kind: 'design' as const },
  { name: 'ppt', label: 'PPT 生成', description: '打开 PPT 生成工作台，用原生 ppt-master 模板生成演示文稿', kind: 'presentation' as const },
] as const

let creativeSeed: CreativeSeed | null = null

function openCreativeSurface(seed: CreativeSeed): void {
  creativeSeed = seed
  openSurface(seed.kind === 'design' ? 'design' : 'presentation')
}

function takeCreativeSeed<T extends CreativeSeed['kind']>(kind: T): Extract<CreativeSeed, { kind: T }> | null {
  if (creativeSeed?.kind !== kind) return null
  const seed = creativeSeed as Extract<CreativeSeed, { kind: T }>
  creativeSeed = null
  return seed
}

// aria-modal alone does not retain keyboard focus. The command palette is a
// nested modal, so its own trap temporarily supersedes the workbench trap.

function OpenDesignDock(props: ComposerDockProps) {
  return <NativeConversationBridgeMount input={props.input} inputActions={props.inputActions} sessionId={props.sessionId} />
}

function CommandPalette({ open, surface, available, select, close }: { open: boolean; surface: Surface; available: Surface[]; select: (surface: Surface) => void; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const matches = available.filter(item => `${surfaceMeta[item].label} ${surfaceMeta[item].eyebrow}`.toLowerCase().includes(query.trim().toLowerCase()))
  useEffect(() => { if (open) setQuery('') }, [open])
  useEffect(() => { setActiveIndex(index => Math.min(index, Math.max(matches.length - 1, 0))) }, [matches.length])
  useFocusTrap(ref, open)
  if (!open) return null
  const choose = (item: Surface | undefined) => { if (item === undefined) return; select(item); close() }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); setActiveIndex(index => matches.length ? (index + 1) % matches.length : 0) }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setActiveIndex(index => matches.length ? (index - 1 + matches.length) % matches.length : 0) }
    else if (event.key === 'Enter') { event.preventDefault(); choose(matches[activeIndex]) }
  }
  return <div ref={ref} className="lumo-command-layer" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) close() }}><section className="lumo-command" role="dialog" aria-modal="true" aria-label="Lumo 工作区菜单"><header><div><span className="lumo-eyebrow">快速跳转</span><b>跳转到工作区</b></div><kbd>ESC</kbd></header><label className="lumo-command-search"><span>⌘</span><input autoFocus value={query} onChange={event => setQuery(event.target.value)} onKeyDown={onKeyDown} placeholder="搜索工作区" aria-label="搜索工作区" /></label><div className="lumo-command-list">{matches.length ? matches.map((item, index) => <button type="button" key={item} className={surface === item || activeIndex === index ? 'active' : ''} onClick={() => choose(item)}><Glyph surface={item} /><span><b>{surfaceMeta[item].label}</b><small>{surfaceMeta[item].description}</small></span></button>) : <Empty>没有匹配的工作区。</Empty>}</div><footer><span>↑↓ 选择</span><span>Enter 打开</span><span>Esc 关闭</span></footer></section></div>
}

function DeploymentBanner({ deployment }: { deployment: DeploymentState }) {
  const local = deployment.mode === 'local'
  return <section className={`lumo-deployment-banner ${local ? 'local' : deployment.mode}`} aria-label="当前部署形态"><div className="lumo-deployment-mode"><span className="lumo-deployment-signal"><i className="lumo-live-dot" />{local ? '本地模式' : deployment.mode === 'cluster' ? '集群模式' : '单机模式'}</span><b>{deployment.label}</b><small>{deployment.storage === 'sqlite' ? '本机 SQLite' : '服务端 PostgreSQL'}</small></div><div className="lumo-deployment-line"><span>{local ? '本地单机不连接任何分布式中间件' : deployment.mode === 'cluster' ? '集群能力由服务端配置与就绪门禁共同决定' : '服务器单例：服务端组件各一份'}</span>{deployment.middleware.length ? <div className="lumo-middleware-list">{deployment.middleware.map(item => <i key={item}>{item}</i>)}</div> : <strong>无 RocketMQ · 无 Nacos · 无 MinIO · 无 Redis</strong>}</div><span className={`lumo-deployment-gate ${deployment.clusterReady ? 'ready' : ''}`}>{deployment.clusterReady ? '集群已就绪' : deployment.clusterOnly ? '集群未解锁' : local ? '离线优先' : '单机服务'}</span></section>
}

// 磁性按钮：早期「按钮跟随指针」的花式动效。已简化为普通按钮，避免廉价交互噪音。

/** Destructive action that arms on first click and confirms inline.
 *
 * The desktop shell runs in a WKWebView whose UI delegate does not surface
 * window.confirm, so a native confirmation would silently cancel the action.
 */

// 点击火花：早期装饰性粒子动效。已按「克制、不廉价」的视觉方向移除，仅保留定位用
// 的包裹层，避免改变壳内的绝对定位上下文。

function countOnline(data: Overview): number { return Object.values(data.services).filter(service => service.ok).length }
function rowsOf<T>(result: UpstreamResult | undefined, key: string): T[] { const data = result?.data; if (typeof data !== 'object' || data === null) return []; const value = (data as Record<string, unknown>)[key]; return Array.isArray(value) ? value as T[] : [] }

/** Obsidian 打开协议 URI（Mac/Linux/Windows 通用；路径与名称需 url-encode）。 */

/** vault 名 = 目录 basename（Obsidian 以目录名标识 vault）；无配置时为空串。 */

/** vault docId（base64url(相对路径)）→ vault 相对路径（与 Provider 的编码互逆）。 */

function SkillsSurface({ onClose }: { onClose: () => void }) {
  const [runtime, setRuntime] = useState<SkillSnapshot | null>(null)
  const [governance, setGovernance] = useState<GovernanceSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [creating, setCreating] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('')
  const [selectedName, setSelectedName] = useState('')
  const [selectedGoverned, setSelectedGoverned] = useState<GovernedSkill | null>(null)
  const [selectedVersion, setSelectedVersion] = useState<GovernedSkillVersion | null>(null)
  const [versionLoading, setVersionLoading] = useState(false)
  const [publishingVersion, setPublishingVersion] = useState(false)
  const [promotingVersion, setPromotingVersion] = useState(false)
  const [deletingSkill, setDeletingSkill] = useState('')
  const load = useCallback(async () => {
    setLoading(true); setError('')
    try {
      const [runtimeData, governanceData] = await Promise.all([api<SkillSnapshot>('/lumo/api/skills'), api<GovernanceSnapshot>('/lumo/api/governance')])
      setRuntime(runtimeData); setGovernance(governanceData)
      setSelectedName(current => current || runtimeData.skills[0]?.name || '')
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setLoading(false) }
  }, [])
  useEffect(() => { void load() }, [load])
  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    const fields = new FormData(form)
    const name = String(fields.get('name') ?? '').trim()
    const kind = String(fields.get('kind') ?? 'prompt')
    const description = String(fields.get('description') ?? '').trim()
    const version = String(fields.get('version') ?? '1.0.0').trim()
    const content = String(fields.get('content') ?? '').trim()
    if (!name) { setNotice('请输入技能名称。'); return }
    if (!content) { setNotice('请填写技能版本内容；治理目录不会创建没有来源内容的技能。'); return }
    setCreating(true)
    try {
      await api<GovernedSkill>('/lumo/api/governance/skills', { method: 'POST', body: JSON.stringify({ name, kind, description, current_version: version, content, visibility: 'private' }) })
      form.reset(); setNotice(governance?.local ? `本地技能「${name}」已创建并载入运行时。` : `私有${kind === 'workflow' ? '工作流' : '提示词'}技能「${name}」的 ${version} 内容已进入治理目录。`); await load()
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setCreating(false) }
  }
  const viewGoverned = async (skill: GovernedSkill) => {
    setSelectedGoverned(skill); setSelectedVersion(null); setVersionLoading(true)
    try {
      setSelectedVersion(await api<GovernedSkillVersion>(`/lumo/api/governance/skills/${encodeURIComponent(skill.id)}/versions/${encodeURIComponent(skill.current_version)}`))
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setVersionLoading(false) }
  }
  const createVersion = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    if (selectedGoverned === null) return
    const fields = new FormData(event.currentTarget)
    const version = governance?.local ? selectedGoverned.current_version : String(fields.get('version') ?? '').trim()
    const content = String(fields.get('content') ?? '').trim()
    if (!version || !content) { setNotice('新版本号和内容均为必填。'); return }
    setPublishingVersion(true)
    try {
      if (governance?.local) {
        await api<GovernedSkill>(`/lumo/api/governance/skills/${encodeURIComponent(selectedGoverned.id)}`, { method: 'PATCH', body: JSON.stringify({ description: String(fields.get('description') ?? '').trim(), content }) })
        const next = await api<GovernedSkillVersion>(`/lumo/api/governance/skills/${encodeURIComponent(selectedGoverned.id)}/versions/${encodeURIComponent(version)}`)
        setSelectedVersion(next)
        setNotice(`本地技能「${selectedGoverned.name}」已修改并重新载入运行时。`)
      } else {
        const next = await api<GovernedSkillVersion>(`/lumo/api/governance/skills/${encodeURIComponent(selectedGoverned.id)}/versions`, { method: 'POST', body: JSON.stringify({ version, content }) })
        setSelectedVersion(next); setSelectedGoverned({ ...selectedGoverned, current_version: next.version }); form.reset()
        setNotice(`已保存不可覆盖的治理版本 ${next.version}；它尚未自动发布到运行时。`)
      }
      await load()
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setPublishingVersion(false) }
  }
  const deleteGoverned = async (skill: GovernedSkill) => {
    setDeletingSkill(skill.id)
    try {
      await api(`/lumo/api/governance/skills/${encodeURIComponent(skill.id)}`, { method: 'DELETE' })
      if (selectedGoverned?.id === skill.id) { setSelectedGoverned(null); setSelectedVersion(null) }
      setNotice(`本地技能「${skill.name}」已删除。`)
      await load()
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setDeletingSkill('') }
  }
  const publishVersion = async () => {
    if (selectedGoverned === null || selectedVersion === null) return
    setPromotingVersion(true)
    try {
      const published = await api<GovernedSkill>(`/lumo/api/governance/skills/${encodeURIComponent(selectedGoverned.id)}/versions/${encodeURIComponent(selectedVersion.version)}/publish`, { method: 'POST' })
      setSelectedGoverned(published)
      setNotice(`已将不可变版本 ${selectedVersion.version} 发布为运行时快照。节点仍需由 Provisioner 对账并安装后才会实际调用。`)
      await load()
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setPromotingVersion(false) }
  }
  const governed = rowsOf<GovernedSkill>(governance?.catalog, 'skills')
  const effective = rowsOf<GovernedSkill>(governance?.effective, 'skills')
  const skills = runtime?.skills ?? []
  const filteredSkills = useMemo(() => skills.filter(skill => `${localizedSkillName(skill.name)} ${localizedSkillDescription(skill)} ${localizedProvider(skill.provider)}`.toLowerCase().includes(filter.toLowerCase())), [filter, skills])
  const selected = skills.find(skill => skill.name === selectedName) ?? filteredSkills[0]
  return <div className="lumo-surface lumo-skills-surface lumo-workspace-page">
    <WorkspaceHero surface="skills" onClose={onClose} statement="查看运行时技能，管理可用版本。" description="技能目录、调用策略和治理版本集中在此处。">
      <div className={'lumo-workspace-status' + (error ? ' degraded' : '')}><span>技能状态</span><b><i aria-hidden="true" />{loading ? '正在同步' : error ? '目录不可用' : '目录已同步'}</b><dl><div><dt>运行时</dt><dd>{skills.length}</dd></div><div><dt>模型可调用</dt><dd>{skills.filter(skill => skill.invocation.modelInvocable).length}</dd></div><div><dt>治理目录</dt><dd>{governed.length}</dd></div></dl><small>{governance?.local ? '本地技能管理' : governance?.catalog.ok ? '治理服务已连接' : '当前部署无治理目录'}</small></div>
    </WorkspaceHero>
    <div className="lumo-workspace-toolbar"><button type="button" className="lumo-button lumo-secondary" onClick={() => openSurface('connectors')}>连接器管理</button><BusyButton className="lumo-secondary" busy={loading} onClick={() => void load()}>重新同步</BusyButton></div>
    {error ? <Notice error>{error}</Notice> : null}{notice ? <Notice close={() => setNotice('')}>{notice}</Notice> : null}
    <div className="lumo-metric-grid"><Metric label="运行时可见" value={String(skills.length)} note={runtime?.complete === false ? '目录仍在收敛' : '目录已完整'} tone="mint" /><Metric label={governance?.local ? '本地自建' : '治理目录'} value={String(governed.length)} note={governance?.local ? '保存在桌面数据目录' : governance?.catalog.ok ? '集群目录' : '当前模式不可用'} /><Metric label="模型可调用" value={String(skills.filter(skill => skill.invocation.modelInvocable).length)} note="调用策略" /><Metric label="当前生效" value={String(effective.length)} note="生效策略" /></div>
    <Section title="运行时技能" meta={loading ? '正在读取技能目录' : '当前运行时快照'} actions={<label className="lumo-filter"><span>筛选</span><input value={filter} onChange={event => setFilter(event.target.value)} placeholder="技能名或提供方" /></label>}>
      {loading ? <div className="lumo-skill-grid">{[0, 1, 2, 3].map(index => <div className="lumo-skeleton-skill" key={index}><span /><div><b /><i /><i /></div></div>)}</div> : filteredSkills.length ? <div className="lumo-skill-layout"><div className="lumo-skill-grid">{filteredSkills.map((skill, index) => <SpotlightCard className={`lumo-skill-card ${selected?.name === skill.name ? 'selected' : ''}`} index={index} key={skill.name} onClick={() => setSelectedName(skill.name)}><span className="lumo-skill-mark">{localizedSkillName(skill.name).slice(0, 1)}</span><div><b>{localizedSkillName(skill.name)}</b><p>{localizedSkillDescription(skill)}</p><small>{localizedSkillWhenToUse(skill)}</small><footer><i>{localizedProvider(skill.provider)}</i><span>{skill.invocation.modelInvocable ? '模型可调用' : '仅用户可调用'}</span></footer></div></SpotlightCard>)}</div><aside className="lumo-inspector lumo-skill-inspector">{selected ? <><span className="lumo-inspector-label">技能检查</span><h3>技能详情 · {localizedSkillName(selected.name)}</h3><p>{localizedSkillDescription(selected)}</p><div className="lumo-detail-stack"><div><span>技能状态</span><b>运行时目录</b></div><div><span>来源</span><b>{localizedSource(selected.source)}</b></div><div><span>提供方</span><b>{localizedProvider(selected.provider)}</b></div><div><span>用户可调用</span><b>{selected.invocation.userInvocable ? '允许' : '关闭'}</b></div><div><span>模型可调用</span><b>{selected.invocation.modelInvocable ? '允许' : '关闭'}</b></div></div></> : <Empty>选择技能查看详细策略。</Empty>}</aside></div> : <Empty>当前技能目录没有匹配项。</Empty>}
    </Section>
    <Section title={governance?.local ? '创建本地技能' : '创建治理技能'} meta={governance?.local ? '保存后立即进入本机运行时' : '创建首个不可覆盖版本；初始为未发布草稿'}><form className="lumo-governance-form lumo-governance-skill-form lumo-skill-compose" onSubmit={create}><label><span>技能名称</span><input name="name" maxLength={120} placeholder="例如：campaign-review" /></label><label><span>技能类型</span><select name="kind" defaultValue="prompt"><option value="prompt">提示词技能</option><option value="workflow">工作流技能</option></select></label><label><span>首个版本</span><input name="version" defaultValue="1.0.0" maxLength={64} /></label><label className="wide"><span>用途说明</span><input name="description" maxLength={500} placeholder="说明它解决什么问题，以及何时使用" /></label><label className="wide"><span>版本内容</span><textarea name="content" aria-label="技能版本内容" maxLength={131072} rows={7} placeholder={'---\nname: campaign-review\ndescription: 审核营销活动内容\n---\n\n写入提示词、工作流约定或 Markdown 技能说明。'} /></label><BusyButton type="submit" busy={creating} className="lumo-primary">{governance?.local ? '创建技能' : '保存技能草稿'}</BusyButton></form><p className="lumo-form-hint">{governance?.local ? '技能保存在桌面应用数据目录，创建或修改后会立即刷新本机技能列表。' : '保存只创建治理草稿。发布要求内容含有效 SKILL.md frontmatter（名称须与技能名称一致、必须有 description）；realm_admin 选择的发布源仍须在受保护发布环境中签名为 Registry 制品，之后 Provisioner 才会验签、对账并安装到节点。'}</p></Section>
    <Section title={governance?.local ? '本地技能目录' : '治理技能目录'} meta={governance?.catalog.ok ? `${governed.length} 条` : `HTTP ${governance?.catalog.status ?? '未连接'}`}>
      {governed.length ? <div className="lumo-table-list lumo-skill-admin-list">{governed.map(skill => <div key={skill.id} className={selectedGoverned?.id === skill.id ? 'selected' : ''}><span><b>{localizedSkillName(skill.name)}</b><small>{skill.description || '未填写用途说明'} · 创建者 {skill.created_by}</small></span><i>{localizedSkillKind(skill.kind)}</i><em>{localizedVisibility(skill.visibility)} · 版本 {skill.current_version}</em><span className="lumo-row-actions"><button type="button" className="lumo-button lumo-secondary lumo-version-open" onClick={() => void viewGoverned(skill)}>{governance?.local ? '编辑' : '查看内容'}</button>{governance?.local ? <ConfirmButton busy={deletingSkill === skill.id} confirmLabel="确认删除" onConfirm={() => deleteGoverned(skill)}>删除</ConfirmButton> : null}</span></div>)}</div> : <Empty>{governance?.catalog.error || (governance?.local ? '尚未创建本地技能。' : '当前部署模式没有治理技能目录，运行时技能目录仍可独立使用。')}</Empty>}
    </Section>
    {selectedGoverned ? <Section title={`${governance?.local ? '编辑本地技能' : '治理版本'} · ${localizedSkillName(selectedGoverned.name)}`} meta={versionLoading ? '正在读取来源内容' : `当前版本 ${selectedGoverned.current_version}`}><div className="lumo-governed-version-layout"><div className="lumo-governed-source"><p>{selectedVersion ? `来源摘要 ${selectedVersion.digest} · 创建者 ${selectedVersion.created_by}` : '版本内容会显示在这里。'}</p><pre>{selectedVersion?.content ?? (versionLoading ? '正在读取…' : '未能读取该版本内容。')}</pre><small>{governance?.local ? '保存修改后，本机技能运行时会立即刷新。' : selectedGoverned.published_version === selectedVersion?.version ? `此版本已选为治理运行时源${selectedGoverned.published_digest ? ` · ${selectedGoverned.published_digest}` : ''}；还需由受信任发布器签名为 Registry Bundle，节点安装事实以 Provisioner 回报为准。` : '这是治理草稿内容，尚未成为可构建的运行时源。'}</small></div><form className="lumo-stacked-form lumo-version-form" onSubmit={createVersion}><b>{governance?.local ? '修改当前技能' : '保存新草稿版本'}</b>{governance?.local ? <label><span>用途说明</span><input name="description" maxLength={500} defaultValue={selectedGoverned.description ?? ''} /></label> : <label><span>新版本号</span><input name="version" maxLength={64} placeholder="例如：1.1.0" /></label>}<label><span>{governance?.local ? '技能内容' : '新版本内容'}</span><textarea key={selectedVersion?.digest ?? selectedGoverned.id} name="content" aria-label={governance?.local ? '编辑技能内容' : '新技能版本内容'} maxLength={131072} rows={7} defaultValue={governance?.local ? selectedVersion?.content ?? '' : undefined} placeholder={'---\nname: campaign-review\ndescription: 审核营销活动内容\n---\n\n写入技能说明。'} /></label><div className="lumo-form-actions"><BusyButton type="submit" busy={publishingVersion} className="lumo-primary">{governance?.local ? '保存修改' : '保存新版本'}</BusyButton>{governance?.local ? null : <BusyButton type="button" busy={promotingVersion} disabled={selectedVersion === null || selectedVersion.version === selectedGoverned.published_version} className="lumo-secondary" onClick={() => void publishVersion()}>发布为运行时源</BusyButton>}</div><small>{governance?.local ? '名称用于命令调用，创建后不可修改；用途说明和技能内容可以随时编辑。' : '仅创建者或 realm_admin 可以读取和写入来源；发布运行时源仅限 realm_admin。签名制品构建与节点实际安装分别由受保护发布器和 Provisioner 完成。'}</small></form></div></Section> : null}
    {selectedGoverned && !governance?.local ? <SkillAccessPanel key={selectedGoverned.id} request={api} skillID={selectedGoverned.id} version={selectedVersion?.version ?? selectedGoverned.current_version} /> : null}
  </div>
}

const SKILLHUB_TABS: SkillHubTab[] = ['专家', '技能']
const SKILLHUB_KIND: Record<SkillHubTab, SkillHubKind> = { '专家': 'pack', '技能': 'skill' }
/** 与 SkillHub 官网一致的分页大小：服务端单页上限 100，24 一页在 4 列网格里是 6 行。 */
const SKILLHUB_PAGE_SIZE = 24

const skillhubTabMeta: Record<SkillHubTab, { label: string; meta: string; empty: string; placeholder: string }> = {
  '专家': { label: '专家', meta: '带角色与技能组合的协作伙伴', empty: '没有匹配的专家。', placeholder: '搜索专家名称、职责或场景…' },
  '技能': { label: '技能', meta: '可安装的单项能力', empty: 'SkillHub 没有匹配的技能。', placeholder: '搜索技能，例如「文档」「爬虫」「PPT」…' },
}

const skillhubTagAccent: Record<string, string> = {
  '办公效率': 'blue', '内容创作': 'orange', '开发编程': 'violet', '数据分析': 'cyan', '设计多媒体': 'orange', 'AI Agent': 'mint', '知识管理': 'green', '生活服务': 'orange', 'Pay Skill': 'cyan',
  '科技': 'violet', '医疗': 'green', '人力资源': 'blue', '金融': 'cyan', '法律': 'blue', '媒体': 'orange', '玄学': 'violet', '内容': 'orange',
  '模型推理': 'violet', '客户端': 'blue', '工作流': 'mint', '记忆': 'green', '联网工具': 'cyan', '安全管理': 'orange', '趣味换装': 'orange',
}

function metricValue(value: number): string {
  if (value >= 10000) return (value / 10000).toFixed(1) + '万'
  return String(value)
}

const SEED_SKILLHUB_FILTERS: Record<SkillHubTab, string[]> = {
  '专家': ['全部', '金融', '科技', '设计', '营销', '法律', '学术', '教育', '人力资源', '电商', '媒体', '医疗', '玄学'],
  '技能': ['全部', '办公效率', '开发编程', '知识管理', '生活服务', '数据分析'],
}

function SkillHubMark({ icon, name, tone }: { icon?: string | undefined; name: string; tone: string }) {
  const [broken, setBroken] = useState(false)
  if (icon && !broken) return <span className="lumo-skillhub-mark has-icon" data-tone={tone}><img src={icon} alt="" loading="lazy" onError={() => setBroken(true)} /></span>
  return <span className="lumo-skillhub-mark" data-tone={tone}>{name.replace(/^[\w.-]+\//, '').slice(0, 1).toUpperCase()}</span>
}

function SkillHubCard({ children, tone, index }: { children: ReactNode; tone: string; index: number }) {
  return <article className="lumo-skillhub-card" data-tone={tone} style={{ '--lumo-order': String(index) } as CSSProperties}>{children}</article>
}

/**
 * 宿主 dsh 当前生效的模型（provider + model）。
 *
 * 创建 / 编辑专家不再让用户手填 Provider 与模型，而是沿用「当前选中的模型」。
 * 该状态归宿主所有：`ctx.sessions` 给出当前会话，`ctx.modelDirectories` 给出该会话
 * 解析后的生效模型（未显式选过时回落到模型目录的默认值）。
 *
 * Lumo 的 Surface 拿不到 ctx（`SkillHubSurface()` 无 props，`shell.overlay` 的
 * PropsRuntime 只带 input / inputActions），所以由 `apply()` 在装配时把这个解析器
 * 挂到模块级变量上。**按需解析而不是订阅**：表单打开与提交各解析一次，
 * 避免为一个只读展示去维护跨插件的订阅生命周期。
 */
interface HostModelSelection { provider: string; model: string }

let hostModelResolver: (() => HostModelSelection | undefined) | undefined

function resolveHostModel(): HostModelSelection | undefined {
  try { return hostModelResolver?.() } catch { return undefined }
}

function SkillHubSurface({ onClose }: { onClose: () => void }) {
  const tabsId = useId()
  const capability = useClusterCapabilities(api)
  const [tab, setTab] = useState<SkillHubTab>('专家')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('全部')
  // 输入 320ms 防抖后提交；切 tab 时立即清空，避免带着旧关键词查询新 tab。
  const [committedQuery, setCommittedQuery] = useState('')
  const [catalog, setCatalog] = useState<SkillHubCatalog | null>(null)
  const [result, setResult] = useState<SkillHubSearchResult | null>(null)
  const [skills, setSkills] = useState<SkillHubSkill[]>([])
  const [packs, setPacks] = useState<SkillHubPack[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(true)
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [searchRevision, setSearchRevision] = useState(0)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [installing, setInstalling] = useState('')
  const [experts, setExperts] = useState<AgentPreset[]>([])
  const [expertDirectoryState, setExpertDirectoryState] = useState<OptionalApiResult<{ agent_presets: AgentPreset[] }>['state']>('unavailable')
  const [expertDirectoryError, setExpertDirectoryError] = useState('')
  const [expertDirectoryLocal, setExpertDirectoryLocal] = useState(false)
  const [createExpertOpen, setCreateExpertOpen] = useState(false)
  const [creatingExpert, setCreatingExpert] = useState(false)
  const [editingExpert, setEditingExpert] = useState<AgentPreset | null>(null)
  const expertEditorRef = useRef<HTMLFormElement>(null)
  const [savingExpert, setSavingExpert] = useState(false)
  const [deletingExpert, setDeletingExpert] = useState('')
  // 宿主当前选中的模型；解析不到时保留手填字段（否则服务端 requiredString 会直接 400）。
  const [hostModel, setHostModel] = useState<HostModelSelection | undefined>(undefined)
  const bridge = useNativeConversationBridge()
  const allLabel = '全部'
  // 表单打开时解析一次宿主当前模型；提交时会再解析一次（见 createExpert / updateExpert），
  // 这样表单开着时用户切换了模型也不会写进过期的值。
  useEffect(() => {
    if (!createExpertOpen && editingExpert === null) { setHostModel(undefined); return }
    setHostModel(resolveHostModel())
  }, [createExpertOpen, editingExpert])
  const listEndRef = useRef<HTMLDivElement>(null)
  const loadMoreRef = useRef<() => void>(() => {})
  const searchSeq = useRef(0)
  const loadSeq = useRef(0)

  useEffect(() => { const timer = window.setTimeout(() => setCommittedQuery(query.trim()), 320); return () => window.clearTimeout(timer) }, [query])

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true); setError('')
    const [catalogResult, directoryResult] = await Promise.allSettled([
      api<SkillHubCatalog>('/lumo/api/skillhub/catalog'),
      optionalApi<{ agent_presets: AgentPreset[]; local?: boolean }>('/lumo/api/agent-presets', { agent_presets: [], local: false }),
    ])
    if (loadSeq.current !== seq) return
    if (catalogResult.status === 'fulfilled') {
      setCatalog(catalogResult.value); setNotice(catalogResult.value.notice ?? '')
    } else setError(catalogResult.reason instanceof Error ? catalogResult.reason.message : String(catalogResult.reason))
    if (directoryResult.status === 'fulfilled') {
      const expertDirectory = directoryResult.value
      setExperts(expertDirectory.data.agent_presets ?? [])
      setExpertDirectoryLocal(expertDirectory.data.local === true)
      setExpertDirectoryState(expertDirectory.state)
      setExpertDirectoryError(expertDirectory.error ?? '')
    } else { setExpertDirectoryState('unavailable'); setExpertDirectoryError(String(directoryResult.reason)) }
    setLoading(false)
  }, [])
  useEffect(() => { void load(); return () => { loadSeq.current++; searchSeq.current++ } }, [load])
  const refresh = () => { setSearchRevision(value => value + 1); void load() }

  // 列表恒为 SkillHub 实时分页（浏览也是第 1 页）：服务端按 page/pageSize 翻页并
  // 返回真实 total，因此 tab/关键词/分类变化时重载第 1 页即可，滚动由哨兵追加。
  useEffect(() => {
    const seq = ++searchSeq.current
    setSearching(true); setSearchError('')
    const params = new URLSearchParams({ kind: SKILLHUB_KIND[tab], q: committedQuery, category: filter === allLabel ? '' : filter, page: '1', limit: String(SKILLHUB_PAGE_SIZE) })
    api<SkillHubSearchResult>('/lumo/api/skillhub/search?' + params.toString())
      .then(next => {
        if (searchSeq.current !== seq) return
        setResult(next); setSkills(next.skills ?? []); setPacks(next.packs ?? []); setTotal(next.total); setPage(next.page ?? 1)
      })
      .catch(reason => {
        if (searchSeq.current !== seq) return
        setResult(null); setSkills([]); setPacks([]); setTotal(0); setPage(1)
        setSearchError(reason instanceof Error ? reason.message : String(reason))
      })
      .finally(() => { if (searchSeq.current === seq) setSearching(false) })
    return () => { searchSeq.current++ }
  }, [tab, committedQuery, filter, allLabel, searchRevision])

  const install = async (kind: SkillHubKind, id: string, name: string) => {
    if (installing !== '' || catalog?.canInstall === false) return
    setInstalling(kind + ':' + id); setNotice('')
    try {
      const next = await api<SkillHubCatalog>('/lumo/api/skillhub/install', { method: 'POST', body: JSON.stringify({ kind, id }) })
      setCatalog(next)
      setNotice(next.notice ?? '「' + name + '」已安装。')
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : String(reason))
      try { setCatalog(await api<SkillHubCatalog>('/lumo/api/skillhub/catalog?cached=1')) } catch { /* keep the installation error */ }
    }
    finally { setInstalling('') }
  }

  const createExpert = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (creatingExpert) return
    const form = event.currentTarget
    const fields = new FormData(form)
    const name = String(fields.get('name') ?? '').trim()
    const description = String(fields.get('description') ?? '').trim()
    // 沿用宿主当前选中的模型；解析不到时才回落到手填字段（那时表单会显示这两个输入）。
    const active = resolveHostModel() ?? hostModel
    const provider = active?.provider ?? String(fields.get('provider') ?? '').trim()
    const modelRef = active?.model ?? String(fields.get('model_ref') ?? '').trim()
    const outputProfile = String(fields.get('output_profile') ?? TEXT_OUTPUT_PROFILE)
    const systemPromptRef = String(fields.get('system_prompt_ref') ?? '').trim()
    if (!name || !description) {
      setNotice('请填写专家名称与职责说明。')
      return
    }
    if (!provider || !modelRef) {
      setNotice('没有解析到当前选中的模型，请先选择模型，或填写 Provider 与模型。')
      return
    }
    const profileError = agentOutputProfileError(outputProfile, { system_prompt_ref: systemPromptRef, connector_ids: [], knowledge_space_ids: [] }, capability?.clusterReady === true && !expertDirectoryLocal)
    if (profileError) { setNotice(profileError); return }
    setCreatingExpert(true); setNotice('')
    try {
      const expert = await api<AgentPreset>('/lumo/api/agent-presets', {
        method: 'POST',
        body: JSON.stringify({
          name, description, provider, model_ref: modelRef,
          project_id: String(fields.get('project_id') ?? '').trim(),
          system_prompt_ref: systemPromptRef, output_profile: outputProfile,
          connector_ids: [], knowledge_space_ids: [], max_concurrency: 1,
          max_budget_cents: 0, timeout_seconds: 3600, max_delegation_depth: 0,
        }),
      })
      setExperts(current => [...current.filter(item => item.id !== expert.id), expert])
      setExpertDirectoryState('ok'); setExpertDirectoryError('')
      form.reset(); setCreateExpertOpen(false)
      setNotice(`专家「${name}」已创建，可在项目中继续配置技能与资源。`)
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : String(reason))
    } finally { setCreatingExpert(false) }
  }

  const updateExpert = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (editingExpert === null || savingExpert) return
    const form = event.currentTarget
    const fields = new FormData(form)
    // 与创建一致：沿用宿主当前选中的模型，解析不到才回落到手填字段。
    const active = resolveHostModel() ?? hostModel
    const outputProfile = String(fields.get('output_profile') ?? TEXT_OUTPUT_PROFILE)
    const systemPromptRef = String(fields.get('system_prompt_ref') ?? '').trim()
    const profileError = agentOutputProfileError(outputProfile, { system_prompt_ref: systemPromptRef, connector_ids: editingExpert.connector_ids, knowledge_space_ids: editingExpert.knowledge_space_ids }, capability?.clusterReady === true && !expertDirectoryLocal)
    if (profileError) { setNotice(profileError); return }
    setSavingExpert(true); setNotice('')
    try {
      const updated = await api<AgentPreset>(`/lumo/api/agent-presets/${encodeURIComponent(editingExpert.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          revision: editingExpert.revision,
          name: String(fields.get('name') ?? '').trim(), description: String(fields.get('description') ?? '').trim(),
          provider: active?.provider ?? String(fields.get('provider') ?? '').trim(), model_ref: active?.model ?? String(fields.get('model_ref') ?? '').trim(),
          project_id: String(fields.get('project_id') ?? '').trim(), system_prompt_ref: systemPromptRef, output_profile: outputProfile,
          max_concurrency: Number(fields.get('max_concurrency') ?? 1),
        }),
      })
      setExperts(current => current.map(item => item.id === updated.id ? updated : item))
      const submittedEditorStillOpen = expertEditorRef.current === form
      setEditingExpert(current => current?.id !== updated.id ? current
        : submittedEditorStillOpen ? null : { ...current, revision: updated.revision })
      setNotice(`专家「${updated.name}」已更新。`)
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setSavingExpert(false) }
  }

  const deleteExpert = async (expert: AgentPreset) => {
    setDeletingExpert(expert.id); setNotice('')
    try {
      await api(`/lumo/api/agent-presets/${encodeURIComponent(expert.id)}`, { method: 'DELETE' })
      setExperts(current => current.filter(item => item.id !== expert.id))
      setEditingExpert(current => current?.id === expert.id ? null : current)
      setNotice(`专家「${expert.name}」已删除。`)
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setDeletingExpert('') }
  }

  const installedSkills = new Set(catalog?.installed.skills ?? [])
  const installedPacks = new Set(catalog?.installed.packs ?? [])
  const installedPlugins = new Set(catalog?.installed.plugins ?? [])

  const categoryKey = tab === '技能' ? 'skills' : 'packs'
  const filters = catalog?.categories?.[categoryKey]?.length ? catalog.categories[categoryKey] : SEED_SKILLHUB_FILTERS[tab]

  const loadedCount = tab === '技能' ? skills.length : packs.length
  const hasMore = total > 0 && loadedCount < total

  const mention = (kind: SkillHubKind, id: string) => {
    const names = catalog?.installed.commands?.[`${kind}:${id}`] ?? []
    try {
      if (prepareSkillConversation(names, bridge)) onClose()
      else setNotice('对话服务正在连接，请稍后再试。')
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
  }

  // 底哨兵：滚近末尾就翻页追加。服务端没有总页数，按 loaded < total 判断；排序分页
  // 可能漂移，追加时按 id 去重。jsdom 没有 IntersectionObserver 时跳过（测试确定性）。
  useEffect(() => {
    if (!hasMore || searchError || typeof IntersectionObserver === 'undefined') return
    const node = listEndRef.current
    if (node === null) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) loadMoreRef.current()
    }, { root: null, rootMargin: '320px 0px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasMore, page, searching, searchError, tab, committedQuery, filter])

  const loadMore = () => {
    if (searching || !hasMore) return
    const seq = ++searchSeq.current
    const nextPage = page + 1
    setSearching(true); setSearchError('')
    const params = new URLSearchParams({ kind: SKILLHUB_KIND[tab], q: committedQuery, category: filter === allLabel ? '' : filter, page: String(nextPage), limit: String(SKILLHUB_PAGE_SIZE) })
    api<SkillHubSearchResult>('/lumo/api/skillhub/search?' + params.toString())
      .then(next => {
        if (searchSeq.current !== seq) return
        setResult(next); setTotal(next.total); setPage(next.page ?? nextPage)
        const seenSkills = new Set(skills.map(item => item.id))
        const seenPacks = new Set(packs.map(item => item.id))
        const nextSkills = (next.skills ?? []).filter(item => !seenSkills.has(item.id))
        const nextPacks = (next.packs ?? []).filter(item => !seenPacks.has(item.id))
        setSkills(current => [...current, ...nextSkills])
        setPacks(current => [...current, ...nextPacks])
        // 深层翻页若返回空（或全被去重），说明 service 已到底：把 total 收敛到已加载数防止空转。
        if (nextSkills.length + nextPacks.length === 0) setTotal(loadedCount)
      })
      .catch(reason => { if (searchSeq.current === seq) setSearchError(reason instanceof Error ? reason.message : String(reason)) })
      .finally(() => { if (searchSeq.current === seq) setSearching(false) })
  }
  loadMoreRef.current = loadMore

  const toneFor = (value: string) => skillhubTagAccent[value] ?? 'mint'
  const installedCount = installedSkills.size + installedPacks.size + installedPlugins.size
  const source = result?.source ?? catalog?.source
  const sourceLabel = source === 'skillhub' ? 'SkillHub 实时' : source === 'cache' ? '本地缓存' : source === 'seed' ? '内置示例' : '同步中'
  const expertDirectoryMessage = expertDirectoryError.trim() === 'CLUSTER_ONLY'
    ? '当前部署未启用专属专家目录；创建和管理专属专家需集群模式。'
    : expertDirectoryError || '当前部署只提供 SkillHub 专家模板；连接治理服务后可创建和管理专属专家。'
  const syncedAt = catalog ? new Date(catalog.generatedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : ''
  const switchTab = (next: SkillHubTab) => { if (next === tab) return; setTab(next); setCreateExpertOpen(false); setEditingExpert(null); setQuery(''); setFilter('全部'); setCommittedQuery(''); setSkills([]); setPacks([]); setTotal(0); setPage(1); setResult(null) }
  const visibleExperts = experts.filter(expert => filter === allLabel && `${expert.name} ${expert.description ?? ''} ${expert.provider} ${expert.model_ref}`.toLowerCase().includes(query.trim().toLowerCase()))

  const actions = (kind: SkillHubKind, id: string, name: string, installed: boolean, label = '安装') => {
    const busy = installing === (kind + ':' + id)
    if (installed) return <><span className="lumo-skillhub-installed">已安装</span>{catalog?.installed.commands?.[`${kind}:${id}`]?.length ? <button type="button" className="lumo-button lumo-secondary" onClick={() => mention(kind, id)} aria-label={'在对话中使用 ' + name}>用于对话</button> : <span className="lumo-skillhub-installed">自动调用</span>}</>
    if (catalog?.canInstall === false) return <span className="lumo-skillhub-installed">仅管理员可安装</span>
    if (busy) return <span className="lumo-skillhub-installing"><BusyButton className="lumo-primary" busy>{label}</BusyButton><em>正在安装…</em><span className="lumo-skillhub-progress" role="progressbar" aria-label={`正在安装 ${name}`} aria-valuetext="安装中"><i /></span></span>
    return <BusyButton className="lumo-primary" disabled={installing !== '' || catalog === null || loading} onClick={() => void install(kind, id, name)}>{label}</BusyButton>
  }

  return <div className="lumo-surface lumo-skillhub-surface lumo-workspace-page">
    <WorkspaceHero surface="skillhub" onClose={onClose} statement="找到合适的专家，按需补齐技能。" description="先选专家或单项技能，再按领域与关键词收窄目录。安装状态来自当前工作区，不把目录收录误作已可用。">
      <div className={'lumo-workspace-status' + (error ? ' degraded' : '')}>
        <span>目录状态</span><b><i aria-hidden="true" />{sourceLabel}</b>
        <dl><div><dt>模板</dt><dd>{catalog ? metricValue(catalog.counts.packs) : '—'}</dd></div><div><dt>技能</dt><dd>{catalog ? metricValue(catalog.counts.skills) : '—'}</dd></div><div><dt>已安装</dt><dd>{installedCount}</dd></div></dl>
        <small>{syncedAt ? `${syncedAt} 同步 · ` : ''}专属专家目录{expertDirectoryState === 'ok' ? '已连接' : '未连接'}</small>
      </div>
    </WorkspaceHero>
    {error ? <Notice error>{error}<BusyButton busy={loading} onClick={refresh}>重新读取目录</BusyButton></Notice> : null}
    {notice ? <Notice close={() => setNotice('')}>{notice}</Notice> : null}

    <SkillHubLifecyclePanel request={api} revision={catalog?.generatedAt ?? ''} onChanged={refresh} />

    <div className="lumo-skillhub-modebar">
      <div className="lumo-skillhub-tabs" role="tablist" aria-label="技能中心目录" onKeyDown={event => {
        const index = SKILLHUB_TABS.indexOf(tab)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? SKILLHUB_TABS.length - 1 : event.key === 'ArrowRight' ? (index + 1) % SKILLHUB_TABS.length : event.key === 'ArrowLeft' ? (index + SKILLHUB_TABS.length - 1) % SKILLHUB_TABS.length : -1
        if (next < 0) return
        event.preventDefault(); switchTab(SKILLHUB_TABS[next]!)
        event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
      }}>{SKILLHUB_TABS.map(item => <button type="button" role="tab" id={`${tabsId}-${item}`} aria-controls={`${tabsId}-results`} tabIndex={item === tab ? 0 : -1} aria-label={item} aria-selected={item === tab} key={item} className={item === tab ? 'active' : ''} onClick={() => switchTab(item)}><b><Glyph surface={item === '专家' ? 'agents' : 'skills'} />{item}<span>{catalog ? metricValue(item === '技能' ? catalog.counts.skills : catalog.counts.packs + experts.length) : '–'}</span></b><small>{item === '专家' ? '组合多个技能，处理完整任务' : '按需安装，交给当前对话调用'}</small></button>)}</div>
      <div className="lumo-skillhub-mode-actions">{tab === '专家' ? <button type="button" className="lumo-button lumo-primary lumo-new-expert-button" disabled={expertDirectoryState !== 'ok' || savingExpert} title={expertDirectoryState === 'ok' ? undefined : expertDirectoryMessage} onClick={() => { setEditingExpert(null); setCreateExpertOpen(open => !open) }}>{createExpertOpen ? '收起创建' : '＋ 新建专家'}</button> : <button type="button" className="lumo-button lumo-secondary" onClick={() => openSurface('skills')}>管理已安装技能</button>}<BusyButton className="lumo-secondary" busy={loading || searching} onClick={refresh}>刷新</BusyButton></div>
    </div>

    {tab === '专家' && createExpertOpen ? <form className="lumo-expert-create" onSubmit={createExpert}>
      <header><div><span>CREATE EXPERT</span><h2>创建一个专属专家</h2><p>先定义职责和模型，创建后可在项目中继续配置技能、知识与连接器。</p></div><button type="button" className="lumo-quiet" onClick={() => setCreateExpertOpen(false)} aria-label="关闭新建专家">×</button></header>
      <div className="lumo-expert-create-grid">
        <label><span>专家名称</span><input name="name" required maxLength={160} placeholder="例如：合同复核专家" /></label>
        {hostModel === undefined
          ? <>
            <label><span>Provider</span><select name="provider" defaultValue="openai"><option value="openai">OpenAI</option><option value="anthropic">Anthropic</option><option value="deepseek">DeepSeek</option><option value="custom">自定义 Provider</option></select></label>
            <label><span>模型</span><input name="model_ref" required defaultValue="gpt-5" placeholder="例如：gpt-5" /></label>
          </>
          : <div className="wide lumo-expert-model"><span>模型</span><p>沿用当前选中的模型 <b>{hostModel.provider}</b> · <b>{hostModel.model}</b></p></div>}
        <label><span>项目范围</span><input name="project_id" placeholder="留空则对整个 Realm 生效" /></label>
        <AgentOutputProfileField allowFiles={capability?.clusterReady === true && !expertDirectoryLocal} />
        <label className="wide"><span>职责说明</span><textarea name="description" required maxLength={500} rows={3} placeholder="说明它负责什么、如何判断结果，以及哪些事项需要交回给人。" /></label>
        <label className="wide"><span>系统提示引用 <i>可选</i></span><input name="system_prompt_ref" maxLength={256} placeholder="受保护配置中的引用名称" /></label>
      </div>
      <footer><small>{expertDirectoryState === 'ok' ? '专家会保存为可管理的 Agent 资产。' : '当前部署尚未连接专家资产目录，提交时会保留明确错误。'}</small><span><button type="button" className="lumo-button lumo-secondary" onClick={() => setCreateExpertOpen(false)}>取消</button><BusyButton type="submit" busy={creatingExpert} className="lumo-primary">创建专家</BusyButton></span></footer>
    </form> : null}

    {tab === '专家' && editingExpert ? <form key={editingExpert.id} ref={expertEditorRef} className="lumo-expert-create" onSubmit={updateExpert}>
      <header><div><span>EDIT EXPERT</span><h2>编辑专家</h2><p>修改会保存到专家目录，并立即反映在当前列表中。</p></div><button type="button" className="lumo-quiet" onClick={() => setEditingExpert(null)} aria-label="关闭编辑专家">×</button></header>
      <div className="lumo-expert-create-grid">
        <label><span>专家名称</span><input name="name" required maxLength={160} defaultValue={editingExpert.name} /></label>
        {hostModel === undefined
          ? <>
            <label><span>Provider</span><input name="provider" required maxLength={128} defaultValue={editingExpert.provider} /></label>
            <label><span>模型</span><input name="model_ref" required maxLength={256} defaultValue={editingExpert.model_ref} /></label>
          </>
          : <div className="wide lumo-expert-model"><span>模型</span><p>保存后沿用当前选中的模型 <b>{hostModel.provider}</b> · <b>{hostModel.model}</b>；原为 {editingExpert.provider} · {editingExpert.model_ref}</p></div>}
        <label><span>最大并发</span><input name="max_concurrency" required type="number" min={1} max={1000} defaultValue={editingExpert.max_concurrency} /></label>
        <label><span>项目范围</span><input name="project_id" maxLength={128} defaultValue={editingExpert.project_id ?? ''} placeholder="留空则对整个 Realm 生效" /></label>
        <AgentOutputProfileField profile={editingExpert.output_profile} allowFiles={capability?.clusterReady === true && !expertDirectoryLocal} />
        <label><span>系统提示引用</span><input name="system_prompt_ref" maxLength={256} defaultValue={editingExpert.system_prompt_ref ?? ''} /></label>
        <label className="wide"><span>职责说明</span><textarea name="description" required maxLength={500} rows={3} defaultValue={editingExpert.description ?? ''} /></label>
      </div>
      <footer><small>当前修订 {editingExpert.revision}；若数据已被更新，会提示刷新后重试。</small><span><button type="button" className="lumo-button lumo-secondary" onClick={() => setEditingExpert(null)}>取消</button><BusyButton type="submit" busy={savingExpert} className="lumo-primary">保存修改</BusyButton></span></footer>
    </form> : null}

    <div className="lumo-skillhub-browser">
      <aside className="lumo-skillhub-facet">
        <header><b>领域筛选</b><small>{tab === '专家' ? '按协作场景' : '按单项能力'}</small></header>
        <div className="lumo-skillhub-filters" role="group" aria-label={skillhubTabMeta[tab].label + '分类'}>{filters.map(tag => <button type="button" key={tag} aria-pressed={filter === tag} data-tone={toneFor(tag)} className={filter === tag ? 'active' : ''} onClick={() => setFilter(tag)}>{tag}</button>)}</div>
        <p>筛选只作用于当前目录，切换专家与技能时会重置。</p>
      </aside>
      <section className="lumo-skillhub-results" role="tabpanel" id={`${tabsId}-results`} aria-labelledby={`${tabsId}-${tab}`} tabIndex={0} aria-busy={loading || searching}>
        <div className="lumo-skillhub-toolbar">
          <label className="lumo-skillhub-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.2-4.2" /></svg><input value={query} onChange={event => setQuery(event.target.value)} placeholder={skillhubTabMeta[tab].placeholder} aria-label={'搜索' + skillhubTabMeta[tab].label} />{query ? <button type="button" aria-label="清空搜索" onClick={() => setQuery('')}>×</button> : null}{searching ? <i className="lumo-skillhub-spinner" aria-hidden="true" /> : null}</label>
          <span className="lumo-skillhub-count">{searching && loadedCount === 0 ? '正在查询目录…' : tab === '专家' ? `我的专家 ${visibleExperts.length} · 模板 ${metricValue(total)}` : `共 ${metricValue(total)} 个技能${hasMore ? ` · 已加载 ${loadedCount}` : ''}`}</span>
        </div>

    {searchError ? <Notice error>{searchError}<BusyButton busy={searching} onClick={() => loadedCount > 0 ? loadMore() : setSearchRevision(value => value + 1)}>重试查询</BusyButton></Notice> : null}
    {loading || (searching && loadedCount === 0 && visibleExperts.length === 0) ? <div className="lumo-skillhub-grid" role="status" aria-label="正在加载目录">{[0, 1, 2, 3, 4, 5].map(index => <div className="lumo-skeleton-skill" key={index}><span /><div><b /><i /><i /></div></div>)}</div>
      : tab === '技能' ? (skills.length ? <div className="lumo-skillhub-grid">{skills.map((skill, index) => <SkillHubCard key={skill.id} index={index} tone={toneFor(skill.tag)}>
        <header><SkillHubMark icon={skill.icon} name={skill.name} tone={toneFor(skill.tag)} /><div className="lumo-skillhub-title"><b title={skill.name}>{skill.name}</b><small>{skill.publisher ? skill.publisher + ' · ' : ''}{skill.source}{skill.verified ? <em className="lumo-skillhub-verified">✓ 认证</em> : null}</small></div></header>
        <p>{skill.description || '暂无描述。'}</p>
        <div className="lumo-skillhub-chips"><span className="lumo-skillhub-tag" data-tone={toneFor(skill.tag)}>{skill.tag}</span>{skill.apiKey ? <span className="lumo-skillhub-key">需 API Key</span> : null}{(skill.tags ?? []).slice(0, 2).map(tag => <span key={tag} className="lumo-skillhub-tag">{tag}</span>)}</div>
        <footer><span className="lumo-skillhub-stats"><span>★ {skill.rating}</span><span>下载 {metricValue(skill.downloads)}</span><code>/{skill.command}</code></span><span className="lumo-skillhub-actions">{actions('skill', skill.id, skill.name, installedSkills.has(skill.id))}</span></footer>
      </SkillHubCard>)}</div> : <Empty>{skillhubTabMeta[tab].empty}</Empty>)
      : <div className="lumo-expert-directory">
        {visibleExperts.length ? <section className="lumo-expert-block"><header><div><b>我的专家</b><span>已创建、可继续治理的 Agent 资产</span></div><em>{visibleExperts.length}</em></header><div className="lumo-skillhub-grid">{visibleExperts.map((expert, index) => <SkillHubCard key={expert.id} index={index} tone="mint">
          <header><span className="lumo-skillhub-mark lumo-expert-mark" data-tone="mint">{expert.name.slice(0, 1)}</span><div className="lumo-skillhub-title"><b title={expert.name}>{expert.name}</b><small>{expert.provider} · {expert.model_ref}</small></div><span className={`lumo-expert-status ${expert.status}`}>{expert.status === 'active' ? '已启用' : '已停用'}</span></header>
          <p>{expert.description || '尚未填写职责说明。'}</p>
          <div className="lumo-skillhub-chips"><span className="lumo-skillhub-tag" data-tone="mint">专属专家</span><span className="lumo-skillhub-tag">{agentOutputProfileLabel(expert.output_profile)}</span>{expert.project_id ? <span className="lumo-skillhub-tag">项目 · {expert.project_id}</span> : <span className="lumo-skillhub-tag">全 Realm</span>}</div>
          <footer><span className="lumo-skillhub-stats"><span>并发 {expert.max_concurrency}</span><span>版本 {expert.version}</span></span><span className="lumo-skillhub-actions"><button type="button" className="lumo-button lumo-secondary" onClick={() => { setCreateExpertOpen(false); setEditingExpert(expert) }}>编辑</button>{expertDirectoryLocal ? <ConfirmButton busy={deletingExpert === expert.id} confirmLabel="确认删除" onConfirm={() => deleteExpert(expert)}>删除</ConfirmButton> : null}</span></footer>
        </SkillHubCard>)}</div></section> : expertDirectoryState !== 'ok' ? <div className="lumo-expert-directory-note"><b>专属专家目录未连接</b><p>{expertDirectoryMessage}</p></div> : null}
        <section className="lumo-expert-block"><header><div><b>专家模板</b><span>按场景预装的一组技能，可直接加入工作区</span></div><em>{metricValue(total)}</em></header>{packs.length ? <div className="lumo-skillhub-grid">{packs.map((pack, index) => <SkillHubCard key={pack.id} index={index} tone={toneFor(pack.category)}>
          <header><SkillHubMark icon={pack.icon} name={pack.name} tone={toneFor(pack.category)} /><div className="lumo-skillhub-title"><b title={pack.name}>{pack.name}</b><small>{pack.role || '通用专家'} · {pack.source}</small></div></header>
          <p>{pack.description || '暂无描述。'}</p>
          <div className="lumo-skillhub-chips"><span className="lumo-skillhub-tag" data-tone={toneFor(pack.category)}>{pack.category}</span><span className="lumo-skillhub-tag">包含 {pack.skills} 个技能</span></div>
          <footer><span className="lumo-skillhub-stats" /><span className="lumo-skillhub-actions">{actions('pack', pack.id, pack.name, installedPacks.has(pack.id), '添加专家')}</span></footer>
        </SkillHubCard>)}</div> : <Empty>{skillhubTabMeta[tab].empty}</Empty>}</section>
      </div>}
        {!loading && hasMore ? <div ref={listEndRef} className="lumo-skillhub-more"><BusyButton busy={searching} className="lumo-secondary" onClick={loadMore}>加载更多{tab === '技能' ? '技能' : '专家模板'}</BusyButton></div> : null}
      </section>
    </div>
  </div>
}

function parseOptionalJSON(value: string, label: string): unknown {
  if (!value.trim()) return undefined
  try { return JSON.parse(value) as unknown } catch { throw new Error(`${label}必须是合法 JSON。`) }
}

function parseOptionalObject(value: string, label: string): Record<string, string> | undefined {
  const parsed = parseOptionalJSON(value, label)
  if (parsed === undefined) return undefined
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${label}必须是 JSON 对象。`)
  return Object.fromEntries(Object.entries(parsed).map(([key, item]) => [key, String(item)]))
}

function splitCSV(value: string): string[] {
  return value.split(/[，,\n]/u).map(item => item.trim()).filter(Boolean)
}

function parseSchedulerRequirements(value: string): Array<{ key: string; value: string }> {
  return splitCSV(value).map(item => {
    const [key, ...rest] = item.split('=')
    return { key: key?.trim() ?? '', value: rest.join('=').trim() }
  }).filter(item => item.key !== '')
}

function ConnectorsSurface({ onClose }: { onClose: () => void }) {
  const [data, setData] = useState<Overview>(emptyOverview)
  const [loading, setLoading] = useState(true)
  const [probeBusy, setProbeBusy] = useState(false)
  const [invokeBusy, setInvokeBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirm, setConfirm] = useState<string | null>(null)
  const [probe, setProbe] = useState<ProbeResult | null>(null)
  const [invokeResult, setInvokeResult] = useState<ProbeResult | null>(null)
  const [approvals, setApprovals] = useState<ConnectorApproval[]>([])
  const [approvalBusy, setApprovalBusy] = useState('')
  const [filter, setFilter] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const [invokeOperation, setInvokeOperation] = useState('')
  const [pathParams, setPathParams] = useState('')
  const [queryParams, setQueryParams] = useState('')
  const [invokeBody, setInvokeBody] = useState('')
  const [invokeKey, setInvokeKey] = useState(() => `ui:${crypto.randomUUID()}`)
  const [compensates, setCompensates] = useState('')
  const [recoveryScope, setRecoveryScope] = useState('')
  useEffect(() => { let active = true; void api<AuthAccount>('/auth/account', { headers: { 'X-Lumo-Auth-Request': '1' } }).then(account => { if (active && account.realm && account.userId) setRecoveryScope(`${account.realm}:${account.userId}`) }).catch(() => { if (active) setRecoveryScope('') }); return () => { active = false } }, [])
  const load = useCallback(async () => { setLoading(true); try { const [next, approvalData, connectorData] = await Promise.all([api<Overview>('/lumo/api/overview'), api<ConnectorApprovals>('/lumo/api/connector-approvals').catch(() => null), api<{ connectors: Row[] }>('/lumo/api/connectors?includeDisabled=true').catch(() => null)]); const merged = { ...next, connectors: connectorData?.connectors ?? next.connectors }; setData(merged); setApprovals(approvalData?.approvals ?? []); setSelectedId(current => current || merged.connectors[0]?.id || ''); setError('') } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) } finally { setLoading(false) } }, [])
  useEffect(() => { void load() }, [load])
  const connectors = useMemo(() => data.connectors.filter(connector => `${connector.name ?? ''} ${connector.id ?? ''} ${connector.protocol ?? ''}`.toLowerCase().includes(filter.toLowerCase())), [data.connectors, filter])
  const selected = data.connectors.find(connector => connector.id === selectedId) ?? connectors[0]
  const operations = selected?.operations ?? []
  useEffect(() => { if (selected && !operations.some(operation => operation.name === invokeOperation) && !compensates) setInvokeOperation(operations[0]?.name ?? '') }, [invokeOperation, operations, selected, compensates])
  const remove = async (connector: Row) => {
    if (!connector.id) return
    try { await api(`/lumo/api/connectors/${encodeURIComponent(connector.id)}`, { method: 'DELETE' }); setConfirm(null); setNotice(`连接器「${connector.name ?? connector.id}」已停用。`); await load() }
    catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
  }
  const enable = async (connector: Row) => {
    if (!connector.id) return
    try { await api(`/lumo/api/connectors/${encodeURIComponent(connector.id)}/enable`, { method: 'POST' }); setNotice(`连接器「${connector.name ?? connector.id}」已恢复。`); await load() }
    catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
  }
  const invokeCurrent = async (approvalId?: string) => {
    if (!selected?.id || !invokeOperation) { setNotice('请选择一个可调用操作。'); return }
    setInvokeBusy(true); setNotice(''); setInvokeResult(null)
    try {
      const result = await api<ProbeResult>(`/lumo/api/connectors/${encodeURIComponent(selected.id)}/invoke`, { method: 'POST', body: JSON.stringify({ operation: invokeOperation, pathParams: parseOptionalObject(pathParams, '路径参数'), query: parseOptionalObject(queryParams, '查询参数'), body: parseOptionalJSON(invokeBody, '请求体'), correlationId: invokeKey, idempotencyKey: invokeKey, ...(compensates ? { compensates } : {}), ...(approvalId === undefined ? {} : { approvalId }) }) })
      setInvokeResult(result); setNotice(`连接器调用已完成，结果经过网关脱敏。${result.execution ? ` 执行回执：${result.execution.id} · ${result.execution.state}` : ''}`)
    } catch (reason) {
      const approval = reason instanceof ApiError && reason.status === 428 && typeof reason.body === 'object' && reason.body !== null ? (reason.body as { approval?: ConnectorApproval }).approval : undefined
      if (approval !== undefined) { setApprovals(current => [approval, ...current.filter(item => item.id !== approval.id)]); setNotice(`高敏感写操作已创建审批「${approval.id}」。管理员批准后，使用下方“按已批准请求执行”按钮重试同一请求。`) }
      else { const receipt = reason instanceof ApiError && reason.body && typeof reason.body === 'object' ? (reason.body as { execution?: { id?: string; state?: string } }).execution : undefined; setNotice(`${reason instanceof Error ? reason.message : String(reason)}${receipt?.id ? ` · 外部执行回执 ${receipt.id}（${receipt.state}），请在下方核查。` : ''}`) }
    }
    finally { setInvokeBusy(false) }
  }
  const invoke = (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); void invokeCurrent() }
  const decideApproval = async (approval: ConnectorApproval, decision: 'approve' | 'reject') => {
    setApprovalBusy(`${decision}:${approval.id}`); setNotice('')
    try { await api(`/lumo/api/connector-approvals/${encodeURIComponent(approval.id)}/${decision}`, { method: 'POST' }); setNotice(decision === 'approve' ? '审批已通过；申请人可按原请求执行一次。' : '审批已拒绝。'); await load() }
    catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setApprovalBusy('') }
  }
  const probeWeb = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const url = String(new FormData(event.currentTarget).get('url') ?? '').trim(); if (!url) { setNotice('请输入需要检查的 URL。'); return }
    setProbeBusy(true); setNotice('')
    try { setProbe(await api('/lumo/api/web/fetch', { method: 'POST', body: JSON.stringify({ url }) })); setNotice('Web 出站策略已返回结果。') }
    catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setProbeBusy(false) }
  }
  return <div className="lumo-surface lumo-connectors-surface lumo-workspace-page">
    <WorkspaceHero surface="connectors" onClose={onClose} statement="管理连接器能力与受控调用。" description="查看已登记能力、审批状态和 Web 出站策略。">
      <div className={'lumo-workspace-status' + (!loading && (error || !data.services.connector?.ok) ? ' degraded' : '')}><span>网关状态</span><b><i aria-hidden="true" />{loading ? '正在同步' : error ? '目录不可用' : data.services.connector?.ok ? '网关已就绪' : '等待网关'}</b><dl><div><dt>连接器</dt><dd>{data.connectors.length}</dd></div><div><dt>操作</dt><dd>{data.connectors.reduce((count, connector) => count + (connector.operations?.length ?? 0), 0)}</dd></div><div><dt>审批</dt><dd>{approvals.length}</dd></div></dl><small>{data.deployment.clusterReady ? '集群配置入口已开放' : '配置入口需要集群模式'}</small></div>
    </WorkspaceHero>
    {error ? <Notice error>{error}</Notice> : null}{notice ? <Notice close={() => setNotice('')}>{notice}</Notice> : null}
    <Section title="连接器目录" meta={`${connectors.length} 个可见能力`} actions={<label className="lumo-filter"><span>搜索</span><input value={filter} onChange={event => setFilter(event.target.value)} placeholder="连接器名称、协议或 ID" /></label>}>
      {connectors.length ? <div className="lumo-connector-layout"><div className="lumo-connector-grid">{connectors.map((connector, index) => <SpotlightCard className={`lumo-connector-card ${selected?.id === connector.id ? 'selected' : ''}`} index={index} key={connector.id} onClick={() => setSelectedId(connector.id ?? '')}><header><span className="lumo-connector-mark">{(connector.name ?? connector.id ?? 'C').slice(0, 1).toUpperCase()}</span><div><b>{connector.name ?? connector.id}</b><small>{connector.protocol ?? '未知协议'} · {connector.operations?.length ?? 0} 项操作</small></div><i className={`lumo-status-dot ${connector.enabled === false ? 'disabled' : ''}`} /></header><div className="lumo-operation-list">{connector.operations?.slice(0, 5).map(operation => <span key={operation.name}>{operation.method || '调用'} · {operation.name}</span>)}</div><footer><span>{connector.enabled === false ? '已停用 · 可恢复' : connector.version ? `能力清单 v${connector.version}` : '能力清单已启用'}</span><span>查看能力 ↗</span></footer>{connector.enabled === false ? <BusyButton className="lumo-primary lumo-small" onClick={event => { event.stopPropagation(); void enable(connector) }}>恢复连接器</BusyButton> : confirm === connector.id ? <div className="lumo-inline-confirm" onClick={event => event.stopPropagation()}><p>停用后运行中的工作流将无法调用它。</p><span><BusyButton onClick={() => setConfirm(null)}>取消</BusyButton><BusyButton className="lumo-danger" onClick={() => void remove(connector)}>确认停用</BusyButton></span></div> : <BusyButton className="lumo-danger lumo-small" onClick={event => { event.stopPropagation(); setConfirm(connector.id ?? null) }}>停用连接器</BusyButton>}</SpotlightCard>)}</div><aside className="lumo-inspector lumo-connector-inspector">{selected ? <><span className="lumo-inspector-label">连接器检查</span><h3>连接器详情 · {selected.name ?? selected.id}</h3><p>所有外部调用都经过网关策略、凭证闸门、限流、熔断和审计。</p><div className="lumo-detail-stack"><div><span>连接器 ID</span><b>{selected.id}</b></div><div><span>协议</span><b>{selected.protocol ?? '未声明'}</b></div><div><span>版本</span><b>{selected.version ?? '未声明'}</b></div><div><span>可用操作</span><b>{selected.operations?.length ?? 0}</b></div></div><div className="lumo-operation-detail"><span>操作面</span>{selected.operations?.length ? selected.operations.map(operation => <div key={operation.name}><b>{operation.name}</b><small>{operation.method || '调用'} · {operation.write ? '写入需审批' : '只读'}</small></div>) : <Empty>该能力清单没有声明操作。</Empty>}</div>{selected.enabled === false ? <Empty>该连接器已停用，恢复后才能再次调用。</Empty> : <form className="lumo-invoke-form" onSubmit={invoke}><p>本次业务请求标识：{invokeKey}</p><button type="button" className="lumo-button lumo-secondary" disabled={invokeBusy} onClick={() => { setInvokeKey(`ui:${crypto.randomUUID()}`); setCompensates(''); setInvokeResult(null); setNotice('已创建新的业务请求。请核对操作与参数后提交。') }}>开始新的业务请求</button>{compensates ? <p>独立补偿原执行：{compensates}。请选择已声明的补偿操作；网关会要求新审批。</p> : null}<label><span>操作</span><select value={invokeOperation} onChange={event => setInvokeOperation(event.target.value)}><option value="" disabled>选择操作</option>{operations.map(operation => <option key={operation.name} value={operation.name}>{operation.name} · {operation.method || '调用'}</option>)}</select></label><label><span>路径参数 JSON</span><textarea rows={2} value={pathParams} onChange={event => setPathParams(event.target.value)} placeholder='{"id":"order-42"}' /></label><label><span>查询参数 JSON</span><textarea rows={2} value={queryParams} onChange={event => setQueryParams(event.target.value)} placeholder='{"limit":"20"}' /></label><label><span>请求体 JSON</span><textarea rows={3} value={invokeBody} onChange={event => setInvokeBody(event.target.value)} placeholder='{"dryRun":true}' /></label><BusyButton type="submit" busy={invokeBusy} className="lumo-primary">受控调用</BusyButton></form>}{invokeResult ? <div className="lumo-invoke-result"><div><b>{invokeResult.status ?? '未返回'}</b><span>{invokeResult.contentType ?? '响应'} · {invokeResult.durationMs ?? 0} ms</span></div><small>{invokeResult.redacted ? '响应已按策略脱敏' : '响应未脱敏'}</small><pre>{typeof invokeResult.body === 'string' ? invokeResult.body : JSON.stringify(invokeResult.body ?? {}, null, 2)}</pre></div> : null}</> : <Empty>当前没有可见连接器。</Empty>}</aside></div> : <Empty>{loading ? '正在读取连接器能力清单' : '连接器清单为空；登记成功的能力清单会出现在这里。'}</Empty>}
    </Section>
    <AsksPanel onChange={() => void load()} />
    {data.deployment.clusterReady ? <ConnectorManifestPanel request={api} refresh={load} /> : <div className="lumo-workspace-note" role="status">连接器配置与 OAuth 管理需要集群模式。当前仍可查看已登记连接器、审批和 Web 出站诊断。</div>}
    {data.deployment.clusterReady && selected?.enabled !== false && selected?.id ? <ConnectorAccountPanel request={api} connectorID={selected.id} /> : null}
    <Section title="高敏感写入审批" meta="审批绑定连接器版本、操作和请求参数；每次批准只能执行一次" actions={<BusyButton busy={loading} onClick={() => void load()}>刷新</BusyButton>}>
      {approvals.length ? <div className="lumo-market-note-grid">{approvals.map(approval => <div key={approval.id}><span>{approval.status === 'pending' ? '等待管理员处理' : approval.status === 'approved' ? '已批准 · 等待一次执行' : approval.status === 'consumed' ? '已使用' : approval.status === 'expired' ? '已过期' : '已拒绝'}</span><b>{approval.connector_id} · {approval.operation}</b><small>申请人 {approval.requester_user_id} · v{approval.connector_version} · 到期 {approval.expires_at}{approval.approver_user_id ? ` · 处理人 ${approval.approver_user_id}` : ''}</small>{approval.status === 'pending' ? <span className="lumo-surface-actions"><BusyButton busy={approvalBusy === `approve:${approval.id}`} onClick={() => void decideApproval(approval, 'approve')}>批准</BusyButton><BusyButton className="lumo-danger" busy={approvalBusy === `reject:${approval.id}`} onClick={() => void decideApproval(approval, 'reject')}>拒绝</BusyButton></span> : null}{approval.status === 'approved' && selected?.id === approval.connector_id && invokeOperation === approval.operation ? <BusyButton className="lumo-primary" busy={invokeBusy} onClick={() => void invokeCurrent(approval.id)}>按已批准请求执行</BusyButton> : null}</div>)}</div> : <Empty>没有待展示的连接器审批。高敏感写操作会在网关策略命中后创建一次性审批。</Empty>}
    </Section>
    {recoveryScope ? <ConnectorRecoveryPanel key={recoveryScope} request={api} scope={recoveryScope} onCompensate={receipt => { setSelectedId(receipt.connectorId); setCompensates(receipt.id); setInvokeKey(`ui:${crypto.randomUUID()}`); setInvokeOperation(''); setInvokeResult(null); setNotice(`已准备 ${receipt.operation} 的独立补偿。请在调用表单选择补偿操作与参数，提交后另行审批。`) }} /> : null}
    <Section title="Web 出站诊断" meta="复用连接器网关的 SSRF / 出站策略"><form className="lumo-inline-form" onSubmit={probeWeb}><label><span>目标 URL</span><input name="url" type="url" placeholder="https://api.example.com/health" /></label><BusyButton type="submit" busy={probeBusy} className="lumo-primary">检查策略</BusyButton></form>{probe ? <div className="lumo-probe-result"><b>{probe.status ?? '未返回'}</b><span>{probe.contentType ?? '响应'} · {probe.durationMs ?? 0} ms</span><small>{probe.redacted ? '响应已按策略脱敏' : probe.url ?? '策略允许访问'}</small></div> : <div className="lumo-diagnostic-empty"><span>输入公网 URL 进行一次受控探测</span><small>私有网络、凭证和未经允许的请求会被网关拒绝。</small></div>}</Section>
  </div>
}

function diagramID(value: string): string {
  const normalized = value.toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '')
  return normalized || 'item'
}

function archifyTaskTopology(tasks: DelegatedTask[]) {
  const visible = tasks.slice(0, 8)
  const nodes: Array<Record<string, unknown>> = [{ id: 'lumo-control', lane: 'control', col: 0, type: 'security', label: 'Lumo 控制面', sublabel: '任务与权限事实源' }]
  const edges: Array<Record<string, unknown>> = []
  for (const [index, task] of visible.entries()) {
    const taskNode = `task-${diagramID(task.id)}-${index}`
    const workerID = task.assignee_worker_id ?? task.worker_id ?? task.assignee_user_id
    const workerNode = `worker-${diagramID(workerID)}-${index}`
    const executionNode = `node-${diagramID(task.assigned_node_id ?? 'pending')}-${index}`
    nodes.push(
      { id: taskNode, lane: 'task', col: 2, type: 'messagebus', label: task.title.slice(0, 48), sublabel: `${task.id} · ${localizedTaskDisplayState(task)}` },
      { id: workerNode, lane: 'worker', col: 3, type: 'backend', label: task.assignee_name ?? workerID, sublabel: task.selected_skills.join(' / ') || '意图匹配' },
      { id: executionNode, lane: 'runtime', col: 5, type: task.assigned_node_id ? 'cloud' : 'external', label: task.assigned_node_id ?? '等待执行节点', sublabel: task.state },
    )
    edges.push(
      { id: `route-${index}`, from: 'lumo-control', to: taskNode, label: '分发', variant: 'default' },
      { id: `assign-${index}`, from: taskNode, to: workerNode, label: task.selected_skills.includes('ruflo-orchestration') ? 'Ruflo 子群' : '执行', variant: 'emphasis' },
      { id: `place-${index}`, from: workerNode, to: executionNode, label: '放置', variant: task.last_error ? 'security' : 'default' },
    )
  }
  const first = visible[0]
  const mainPath = first ? ['lumo-control', `task-${diagramID(first.id)}-0`, `worker-${diagramID(first.assignee_worker_id ?? first.worker_id ?? first.assignee_user_id)}-0`, `node-${diagramID(first.assigned_node_id ?? 'pending')}-0`] : undefined
  return {
    schema_version: 1, diagram_type: 'workflow',
    meta: { title: 'Lumo 多智能体任务调度', locale: 'zh-CN', quality_profile: 'standard', viewBox: [960, Math.max(420, visible.length * 92 + 180)] },
    lanes: [{ id: 'control', label: '控制面' }, { id: 'task', label: '业务任务' }, { id: 'worker', label: '智能体 / 执行者' }, { id: 'runtime', label: '运行节点' }],
    nodes, edges, ...(mainPath ? { mainPath } : {}),
  }
}

function downloadArchifyTopology(tasks: DelegatedTask[]): void {
  const blob = new Blob([`${JSON.stringify(archifyTaskTopology(tasks), null, 2)}\n`], { type: 'application/json' })
  downloadFile(blob, `lumo-agent-topology-${new Date().toISOString().replace(/[:.]/gu, '-')}.workflow.json`)
}

function OrchestrationTopology({ tasks, busy, cancel, retry, reassign, showRuns }: {
  tasks: DelegatedTask[]
  busy: string
  cancel: (task: DelegatedTask) => Promise<void>
  retry: (task: DelegatedTask) => Promise<void>
  reassign: (task: DelegatedTask) => Promise<void>
  showRuns: (task: DelegatedTask) => Promise<void>
}) {
  const visible = tasks.slice(0, 8)
  return <div className="lumo-orchestration" data-archify-diagram="workflow">
    <header><div><span className="lumo-inspector-label">任务执行投影 · Archify 导出</span><b>Task → 当前 Run 视图</b><small>展示任务、当前执行者和节点；尚未接入真实子 Agent 运行树。</small></div><button type="button" className="lumo-button lumo-secondary lumo-small" disabled={!visible.length} onClick={() => downloadArchifyTopology(visible)}>导出任务视图 JSON</button></header>
    <div className="lumo-orchestration-lanes"><span>控制面</span><span>业务任务</span><span>智能体 / 执行者</span><span>运行节点</span><span>控制</span></div>
    {visible.length ? <div className="lumo-orchestration-rows">{visible.map(task => {
      const terminal = ['FAILED', 'CANCELLED', 'BLOCKED'].includes(task.state) && !['DONE', 'ARCHIVED', 'REJECTED', 'VERIFYING', 'IN_REVIEW', 'AWAITING_REVIEW'].includes(task.business_state ?? '')
      return <div className="lumo-orchestration-row" key={task.id}>
        <span className="control"><b>Lumo</b><small>授权 · 调度</small></span><i>→</i>
        <span><b>{task.title}</b><small>{task.id} · {localizedTaskDisplayState(task)}</small></span><i>→</i>
        <span className={task.selected_skills.includes('ruflo-orchestration') ? 'ruflo' : ''}><b>{task.assignee_name ?? task.assignee_worker_id ?? task.assignee_user_id}</b><small>{task.selected_skills.includes('ruflo-orchestration') ? 'Ruflo 子群' : task.selected_skills.join(' / ') || '单执行者'}</small></span><i>→</i>
        <span><b>{task.assigned_node_id ?? '等待节点'}</b><small>{task.last_error || task.state}</small></span>
        <span className="lumo-orchestration-actions">
          <BusyButton busy={busy === `runs-${task.id}`} className="lumo-small" onClick={() => void showRuns(task)}>执行详情</BusyButton>
          {['ASSIGNED', 'QUEUED', 'RUNNING'].includes(task.state) ? <BusyButton busy={busy === `task-${task.id}`} className="lumo-small lumo-danger" onClick={() => void cancel(task)}>取消</BusyButton> : null}
          {task.state === 'CANCELLING' ? <em>取消中</em> : null}
          {terminal ? <><BusyButton busy={busy === `retry-${task.id}`} className="lumo-small" onClick={() => void retry(task)}>重试</BusyButton><BusyButton busy={busy === `reassign-${task.id}`} className="lumo-small" onClick={() => void reassign(task)}>改派</BusyButton></> : null}
        </span>
      </div>
    })}</div> : <Empty>还没有可展示的任务；创建委派后会生成真实任务、执行者和节点拓扑。</Empty>}
  </div>
}

function OperationsSurface({ area, setArea }: { area: OperationsArea; setArea: (area: OperationsArea) => void }) {
  const bridge = useNativeConversationBridge()
  const [data, setData] = useState<Overview>(emptyOverview)
  const [organizationAllowed, setOrganizationAllowed] = useState(false)
  const [platformAdmin, setPlatformAdmin] = useState(false)
  const [reviewActor, setReviewActor] = useState<ReviewActor | null>(null)
  const [governance, setGovernance] = useState<GovernanceSnapshot | null>(null)
  const [delegations, setDelegations] = useState<DelegatedTask[]>([])
  const [directory, setDirectory] = useState<DirectoryUser[]>([])
	const [delegationError, setDelegationError] = useState('')
	const [directoryError, setDirectoryError] = useState('')
	const [agentPresets, setAgentPresets] = useState<AgentPreset[]>([])
	const [agentPresetError, setAgentPresetError] = useState('')
	const [agentWorkers, setAgentWorkers] = useState<WorkerProfile[]>([])
	const [agentRuntimeError, setAgentRuntimeError] = useState('')
  const [profileUserID, setProfileUserID] = useState('')
  const [profileTags, setProfileTags] = useState('')
  const [profileNotice, setProfileNotice] = useState('')
  const [profileBusy, setProfileBusy] = useState(false)
  const profileReadEpoch = useRef(0)
  const profileWriteEpoch = useRef(0)
  const profilePending = useRef(false)
  const [profileReady, setProfileReady] = useState(false)
  const [profileRetry, setProfileRetry] = useState(0)
  const [delegationPreview, setDelegationPreview] = useState<DelegationPreview | null>(null)
  const taskDetailEpoch = useRef(0)
  const evidenceEpoch = useRef(0)
  useEffect(() => () => { ++taskDetailEpoch.current; ++evidenceEpoch.current }, [])
	const [runsTask, setRunsTask] = useState<DelegatedTask | null>(null)
	const [taskRuns, setTaskRuns] = useState<TaskRun[]>([])
	const [taskAudit, setTaskAudit] = useState<TaskAuditEvent[]>([])
	const [taskCollaboration, setTaskCollaboration] = useState<TaskCollaborationFacts | null>(null)
	const [collaborationError, setCollaborationError] = useState('')
	const [runEvidence, setRunEvidence] = useState<{ runID: string; result: TaskResultFacts | null } | null>(null)
	const [evidenceError, setEvidenceError] = useState('')
	const [evidenceBusy, setEvidenceBusy] = useState('')
	// 会话控制台按 Run 打开：Run 是运维面唯一能拿到的、指向某个具体会话的句柄
	// （`TaskRun.session_ref`）。没有它就无从知道该控制哪个会话，所以入口挂在 Run 行上。
	const [controlSession, setControlSession] = useState('')
	const [flowVersionDiff, setFlowVersionDiff] = useState<FlowVersionDiff | null>(null)
  const [selectedAssignee, setSelectedAssignee] = useState('')
  const [assignmentMode, setAssignmentMode] = useState<AssignmentMode>('auto')
  const [placement, setPlacement] = useState<Placement | null>(null)
  const [loading, setLoading] = useState(true)
  const [notice, setNotice] = useState('')
  const [dashboard, setDashboard] = useState<Dashboard | null>(null)
  const [dashboardTarget, setDashboardTarget] = useState<{ plan: string; node: string }>()
  const projectDetailEpoch = useRef(0)
  const dashboardReadEpoch = useRef(0)
  const dashboardProjectID = useRef('')
  const overviewEpoch = useRef(0)
  const [busy, setBusy] = useState('')
  const delegationFormRef = useRef<HTMLFormElement>(null)
  const pendingRequestKeys = useRef(new Map<string, string>())
  const operationsPending = useRef(false)
  const delegationPreviewEpoch = useRef(0)
  const delegationPreviewInput = useRef('')
  const previewPending = useRef(false)
  const createOnce = async <T,>(path: string, body: string): Promise<T> => {
    const scope = JSON.stringify([path, body])
    let key = pendingRequestKeys.current.get(scope)
    if (key === undefined) { key = crypto.randomUUID(); pendingRequestKeys.current.set(scope, key) }
    const result = await api<T>(path, { method: 'POST', body, headers: { 'Idempotency-Key': key } })
    // Retain the key after a lost response. Retrying the unchanged action then
    // reads its receipt; a confirmed success allows a deliberate new action.
    if (pendingRequestKeys.current.get(scope) === key) pendingRequestKeys.current.delete(scope)
    return result
  }
  // 从协作空间跳过来时，把那边输入的目标填进工作意图。表单是非受控的（提交时读 FormData），
  // 所以这里直接写 DOM 值——把它改成受控组件会牵动整个表单的取值路径，而收益只是这一处。
  // 取用即清空（见 takeDelegationGoal），所以手动进「项目」不会被上一次的目标污染。
  useEffect(() => {
    if (area !== 'delivery') return
    const goal = takeDelegationGoal()
    if (goal === '') return
    const field = delegationFormRef.current?.elements.namedItem('intent')
    if (field instanceof HTMLTextAreaElement) field.value = goal
  }, [area])

  useEffect(() => {
    let active = true
    const accountRead = api<AuthAccount>('/auth/account', { headers: { 'X-Lumo-Auth-Request': '1' } }).then(account => {
      if (active) setReviewActor(account.realm && account.userId ? { realm: account.realm, userId: account.userId } : null)
      return account
    })
    void Promise.all([
      api<{ organization: boolean }>('/lumo/api/capabilities'),
      accountRead,
    ]).then(([capabilities, account]) => {
      if (active) {
        setOrganizationAllowed(capabilities.organization === true && account.roles.some(role => ['platform_admin', 'realm_admin', 'admin'].includes(role)))
        setPlatformAdmin(account.roles.includes('platform_admin'))
      }
    }).catch(() => { if (active) setOrganizationAllowed(false) })
    return () => { active = false }
  }, [])

  const load = useCallback(async () => {
    const generation = ++overviewEpoch.current
    setLoading(true)
    try {
      const overview = await api<Overview>('/lumo/api/overview')
      const server = overview.deployment.mode !== 'local'
      const delivery = server && area === 'delivery'
      const [governed, taskData, directoryData, presetResult, workerResult] = await Promise.all([
        server && (delivery || area === 'permissions') ? api<GovernanceSnapshot>('/lumo/api/governance') : null,
        delivery ? optionalApi<{ tasks?: DelegatedTask[] }>('/lumo/api/delegations', { tasks: [] }) : { data: { tasks: [] }, error: '' },
        delivery ? optionalApi<{ users?: DirectoryUser[] }>('/lumo/api/users', { users: [] }) : { data: { users: [] }, error: '' },
        delivery ? api<{ agent_presets?: AgentPreset[] }>('/lumo/api/agent-presets')
          .then(result => ({ presets: result.agent_presets ?? [], error: '' }))
          .catch(reason => ({ presets: [] as AgentPreset[], error: reason instanceof Error ? reason.message : String(reason) })) : { presets: [], error: '' },
        delivery ? api<{ workers?: WorkerProfile[] }>('/lumo/api/workers')
          .then(result => ({ workers: (result.workers ?? []).filter(worker => worker.worker_kind === 'agent'), error: '' }))
          .catch(reason => ({ workers: [] as WorkerProfile[], error: reason instanceof Error ? reason.message : String(reason) })) : { workers: [], error: '' },
      ])
		if (generation !== overviewEpoch.current) return
		setData(overview); setGovernance(governed); setDelegations(taskData.data.tasks ?? []); setDirectory(directoryData.data.users ?? []); setDelegationError(taskData.error ?? ''); setDirectoryError(directoryData.error ?? ''); setAgentPresets(presetResult.presets); setAgentPresetError(presetResult.error); setAgentWorkers(workerResult.workers); setAgentRuntimeError(workerResult.error)
    }
    catch (reason) { if (generation === overviewEpoch.current) setNotice(reason instanceof Error ? reason.message : String(reason)); return false }
    finally { if (generation === overviewEpoch.current) setLoading(false) }
  }, [area])
  const refreshOverview = useCallback(async () => { await load() }, [load])
  useEffect(() => {
    const stop = visiblePoll(load, 30_000)
    return () => { stop(); overviewEpoch.current++ }
  }, [load])
  useEffect(() => () => { projectDetailEpoch.current++; taskDetailEpoch.current++; evidenceEpoch.current++ }, [])
  useEffect(() => { if (!directory.some(user => user.id === profileUserID)) setProfileUserID(directory[0]?.id ?? '') }, [directory, profileUserID])
  useEffect(() => {
    const generation = ++profileReadEpoch.current
    ++profileWriteEpoch.current; profilePending.current = false; setProfileBusy(false)
    setProfileTags(''); setProfileNotice(''); setProfileReady(false)
    if (!profileUserID) return
    void optionalApi<{ tags?: string[] }>(`/lumo/api/users/${encodeURIComponent(profileUserID)}/tags`, { tags: [] }).then(result => {
      if (generation !== profileReadEpoch.current) return
      const tags = result.data.tags === null ? [] : result.data.tags
      const valid = result.state === 'ok' && Array.isArray(tags) && tags.every(tag => typeof tag === 'string')
      setProfileTags(valid ? tags!.join(', ') : ''); setProfileReady(valid)
      setProfileNotice(result.error ?? (valid ? '' : '人员标签响应不完整，请重新读取。'))
    })
    return () => { ++profileReadEpoch.current; ++profileWriteEpoch.current }
  }, [profileUserID, profileRetry])
  const run = async <T,>(key: string, success: string, operation: () => Promise<T>): Promise<T | undefined> => { if (operationsPending.current) return undefined; operationsPending.current = true; setBusy(key); try { const result = await operation(); setNotice(success); await load(); return result } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)); return undefined } finally { operationsPending.current = false; setBusy(current => current === key ? '' : current) } }
  const createProject = async (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); const form = event.currentTarget; const name = String(new FormData(form).get('name') ?? '').trim(); if (!name) return; const created = await run('project', `项目「${name}」已创建。`, () => api('/lumo/api/projects', { method: 'POST', body: JSON.stringify({ name }) })); if (created !== undefined) { form.reset(); window.dispatchEvent(new Event(PROJECTS_CHANGED_EVENT)) } }
  const createFlow = async (event: FormEvent<HTMLFormElement>) => { event.preventDefault(); const form = event.currentTarget; const fields = new FormData(form); const project = String(fields.get('project') ?? ''); const name = String(fields.get('name') ?? '').trim(); if (!project || !name) return; const created = await run('flow', `流程「${name}」已创建为草稿。`, () => api(`/lumo/api/projects/${encodeURIComponent(project)}/flows`, { method: 'POST', body: JSON.stringify({ name, definition: { nodes: [{ id: 'start', operator: 'identity' }], edges: [] } }) })); if (created !== undefined) form.reset() }
  const openProject = async (project: Row, plan?: string, node?: string) => {
    if (!project.id) return
    const id = project.id
    const generation = ++projectDetailEpoch.current
    ++dashboardReadEpoch.current
    dashboardProjectID.current = id
    setDashboard(null); setBusy(id); setNotice('')
    try {
      const next = await api<Dashboard>(`/lumo/api/projects/${encodeURIComponent(id)}/dashboard`)
      if (generation !== projectDetailEpoch.current) return
      if (next?.project?.id !== id) throw new Error('项目详情与所选项目不一致，请重新读取。')
      setDashboardTarget(plan && node ? { plan, node } : undefined)
      setDashboard(next)
      selectCurrentProject(id)
    } catch (reason) { if (generation === projectDetailEpoch.current) setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { if (generation === projectDetailEpoch.current) setBusy(current => current === id ? '' : current) }
  }
  const closeDashboard = () => { ++projectDetailEpoch.current; ++dashboardReadEpoch.current; dashboardProjectID.current = ''; setDashboard(null) }
  const triggerFlow = async (flow: Row, action: 'submit' | 'review' | 'run' | 'deprecate' | 'rollback') => {
    const flowID = flow.id; if (!flowID) return
    const body = action === 'review' ? { approve: true, comment: '运营端审核通过' } : action === 'run' ? { input: { source: 'lumo-operations' } } : action === 'rollback' ? { version: Math.max(1, (flow.version ?? 1) - 1) } : {}
    const message = action === 'submit' ? `流程「${flow.name ?? flowID}」已提交审核。` : action === 'review' ? `流程「${flow.name ?? flowID}」已通过审核。` : action === 'deprecate' ? `流程「${flow.name ?? flowID}」已停用。` : action === 'rollback' ? `流程「${flow.name ?? flowID}」已回滚。` : `流程「${flow.name ?? flowID}」试运行完成。`
    const path = `/lumo/api/flows/${encodeURIComponent(flowID)}/${action}`
    await run(flowID, message, () => action === 'run' ? createOnce(path, JSON.stringify(body)) : api(path, { method: 'POST', body: JSON.stringify(body) }))
  }
  const compareFlowVersions = async (flow: Row) => {
    const flowID = flow.id; const currentVersion = flow.version ?? 0
    if (!flowID || currentVersion < 2) { setNotice('至少需要两个已发布快照才能比较版本差异。'); return }
    setBusy(`flow-diff-${flowID}`)
    try {
      const [previous, current] = await Promise.all([
        api<FlowVersionSnapshot>(`/lumo/api/flows/${encodeURIComponent(flowID)}/versions/${currentVersion - 1}`),
        api<FlowVersionSnapshot>(`/lumo/api/flows/${encodeURIComponent(flowID)}/versions/${currentVersion}`),
      ])
      setFlowVersionDiff({ flow, previous, current })
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) } finally { setBusy('') }
  }
  const scheduleTask = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); const fields = new FormData(event.currentTarget); const taskID = String(fields.get('task_id') ?? '').trim(); if (!taskID) { setNotice('请输入任务 ID。'); return }
    const priority = Number(fields.get('priority') ?? 0); const deadline = Number(fields.get('deadline_ms') ?? 0); const weight = Number(fields.get('weight') ?? 1)
    const result = await run<Placement>('placement', `任务「${taskID}」已提交调度。`, () => api<Placement>('/lumo/api/scheduler/placements', { method: 'POST', body: JSON.stringify({ task_id: taskID, cluster_id: String(fields.get('cluster_id') ?? '').trim(), requires: parseSchedulerRequirements(String(fields.get('requires') ?? '')), priority: Number.isFinite(priority) ? priority : 0, residency: String(fields.get('residency') ?? '').trim(), deadline_ms: Number.isFinite(deadline) ? deadline : 0, queue: String(fields.get('queue') ?? 'default').trim(), weight: Number.isFinite(weight) && weight > 0 ? weight : 1, avoid_nodes: splitCSV(String(fields.get('avoid_nodes') ?? '')) }) }))
    if (result) setPlacement(result)
  }
  const refreshPlacement = async () => { if (!placement?.task_id) return; const result = await run<Placement>('placement-refresh', '调度任务状态已刷新。', () => api<Placement>(`/lumo/api/scheduler/placements/${encodeURIComponent(placement.task_id!)}`)); if (result) setPlacement(result) }
  const previewDelegation = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); if (previewPending.current || operationsPending.current) return
    const form = event.currentTarget
    const generation = ++delegationPreviewEpoch.current
    const input = JSON.stringify([...new FormData(form).entries()])
    const fields = new FormData(form); const intent = String(fields.get('intent') ?? '').trim(); if (!intent) { setNotice('请先描述要交付的工作意图。'); return }
    previewPending.current = true
    setDelegationPreview(null); delegationPreviewInput.current = ''
    setBusy('delegation-preview'); setNotice('')
    try {
      const result = await api<DelegationPreview>('/lumo/api/delegations/preview', { method: 'POST', body: JSON.stringify({ intent, project_id: String(fields.get('project_id') ?? '').trim(), required_tags: splitCSV(String(fields.get('required_tags') ?? '')), required_skills: splitCSV(String(fields.get('required_skills') ?? '')), residency: String(fields.get('residency') ?? '').trim() }) })
      if (generation !== delegationPreviewEpoch.current || input !== JSON.stringify([...new FormData(form).entries()])) return
      const strings = (value: unknown): string[] => {
        if (value === null) return []
        if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error('候选人响应不完整，请重新识别。')
        return value as string[]
      }
      if (!result || (result.candidates !== null && !Array.isArray(result.candidates))) throw new Error('候选人响应不完整，请重新识别。')
      delegationPreviewInput.current = input
      const candidates = (result.candidates ?? []).map(candidate => {
        if (!candidate || !(candidate.worker_id || candidate.user_id) || typeof candidate.display_name !== 'string' || typeof candidate.eligible !== 'boolean' || !Number.isFinite(candidate.score) || !Number.isSafeInteger(candidate.active_tasks)) throw new Error('候选人响应不完整，请重新识别。')
        return { ...candidate, worker_id: candidate.worker_id || candidate.user_id, user_id: candidate.user_id || candidate.worker_id,
          matched_tags: strings(candidate.matched_tags), matched_skills: strings(candidate.matched_skills), rationale: strings(candidate.rationale) }
      })
      setDelegationPreview({ ...result, candidates, intent_terms: strings(result.intent_terms), inferred_tags: strings(result.inferred_tags), inferred_skills: strings(result.inferred_skills) }); setSelectedAssignee(candidates.find(candidate => candidate.eligible)?.worker_id ?? ''); setAssignmentMode('auto')
    } catch (reason) { if (generation === delegationPreviewEpoch.current) setNotice(reason instanceof Error ? reason.message : String(reason)) } finally { previewPending.current = false; setBusy(current => current === 'delegation-preview' ? '' : current) }
  }
  const dispatchDelegation = async () => {
    const form = delegationFormRef.current; if (!form || !delegationPreview || operationsPending.current) return
    if (delegationPreviewInput.current !== JSON.stringify([...new FormData(form).entries()])) { setDelegationPreview(null); setNotice('任务条件已变化，请重新识别候选人。'); return }
    const fields = new FormData(form); const intent = String(fields.get('intent') ?? '').trim(); const title = String(fields.get('title') ?? '').trim() || intent
    const submittedInput = JSON.stringify([...fields.entries()])
    const selected = delegationPreview.candidates.find(candidate => candidate.worker_id === selectedAssignee || candidate.user_id === selectedAssignee)
    if (assignmentMode === 'manual' ? !selected?.eligible : !delegationPreview.candidates.some(candidate => candidate.eligible)) { setNotice('当前没有满足条件的执行者，请重新识别候选人。'); return }
    const assignee = selected?.display_name ?? selectedAssignee
    const result = await run<DelegatedTask>('delegation', assignmentMode === 'auto' ? `任务「${title}」已按意图、标签、技能和负载自动分发。` : `任务「${title}」已分发给 ${assignee}。`, async () => {
      const created = await createOnce<DelegationCreated>('/lumo/api/delegations', JSON.stringify({ title, intent, project_id: String(fields.get('project_id') ?? '').trim(), required_tags: splitCSV(String(fields.get('required_tags') ?? '')), required_skills: splitCSV(String(fields.get('required_skills') ?? '')), assignee_user_id: assignmentMode === 'auto' || selected?.worker_kind === 'agent' ? '' : selected?.user_id ?? '', assignee_worker_id: assignmentMode === 'auto' ? '' : selected?.worker_id ?? selectedAssignee, auto_assign: assignmentMode === 'auto', schedule: { cluster_id: String(fields.get('cluster_id') ?? '').trim(), requires: parseSchedulerRequirements(String(fields.get('requires') ?? '')), priority: Number(fields.get('priority') ?? 0) || 0, residency: String(fields.get('residency') ?? '').trim(), queue: 'delegated', weight: 1, avoid_nodes: [] } }))
      return created.task ?? created as DelegatedTask
    })
    if (result && submittedInput === JSON.stringify([...new FormData(form).entries()])) { setDelegationPreview(null); setSelectedAssignee(''); form.reset() }
  }
  const cancelTask = async (task: DelegatedTask) => {
    await run(`task-${task.id}`, `已向执行节点请求取消「${task.title}」；将在收到终态回报后显示最终结果。`, () =>
      api(`/lumo/api/delegations/${encodeURIComponent(task.id)}/cancel`, { method: 'POST' }),
    )
  }
  const recoverTask = (action: 'retry' | 'reassign') => async (task: DelegatedTask) => {
    const label = action === 'retry' ? '重试' : '改派'
    await run(`${action}-${task.id}`, `任务「${task.title}」已${label}，原运行已保留。`, async () => {
      try {
        return await api(`/lumo/api/delegations/${encodeURIComponent(task.id)}/${action}`, {
          method: 'POST', body: JSON.stringify({ reason: `从运营台${label}`, expected_scheduler_task_id: task.scheduler_task_id ?? '' }),
        })
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          await load()
          throw Error('运行或派单条件已变化，请核对当前任务。')
        }
        throw error
      }
    })
  }
  const retryTask = recoverTask('retry'), reassignTask = recoverTask('reassign')
	const showTaskRuns = async (task: DelegatedTask, generation = ++taskDetailEpoch.current) => {
    ++evidenceEpoch.current; setControlSession('')
		setBusy(`runs-${task.id}`)
		setRunEvidence(null); setEvidenceError('')
		try {
			const [runs, audit, collaboration] = await Promise.all([
				api<{ runs?: TaskRun[] }>(`/lumo/api/tasks/${encodeURIComponent(task.id)}/runs`),
				api<{ events?: TaskAuditEvent[] }>(`/lumo/api/tasks/${encodeURIComponent(task.id)}/audit`),
				// 子任务进度与 Run 列表是两条读面：协作面要求委派权限，缺权限时
				// 只有这一块不可用，不能让整张执行视图跟着变成空白。
				optionalApi<TaskCollaborationFacts | null>(`/lumo/api/tasks/${encodeURIComponent(task.id)}/collaboration`, null),
			])
      if (generation !== taskDetailEpoch.current) return
			setRunsTask(task); setTaskRuns(runs.runs ?? []); setTaskAudit(audit.events ?? [])
			setTaskCollaboration(collaboration.data); setCollaborationError(collaboration.error ?? '')
		} catch (reason) { if (generation === taskDetailEpoch.current) setNotice(reason instanceof Error ? reason.message : String(reason)) } finally { if (generation === taskDetailEpoch.current) setBusy('') }
	}
	// 结果全文是独立读面：列表里只有 Run 的调度信息，产出必须单独取，
	// 而且取不到（未上报 / 标识符被代理拒绝）要显示原因，不能显示成空产出。
	const loadRunEvidence = async (task: DelegatedTask, runID: string) => {
    const generation = ++evidenceEpoch.current
		setEvidenceBusy(runID); setEvidenceError(''); setRunEvidence({ runID, result: null })
		try {
			const result = await api<TaskResultFacts>(`/lumo/api/tasks/${encodeURIComponent(task.id)}/runs/${encodeURIComponent(runID)}/result`)
      if (generation !== evidenceEpoch.current) return
			setRunEvidence({ runID, result })
		} catch (reason) { if (generation === evidenceEpoch.current) setEvidenceError(reason instanceof Error ? reason.message : String(reason)) }
		finally { if (generation === evidenceEpoch.current) setEvidenceBusy('') }
	}
	const closeEvidence = () => { ++evidenceEpoch.current; setEvidenceBusy(''); setRunEvidence(null); setEvidenceError('') }
  // 单独读取授权后的详情，分页目录不限制协作任务的可打开范围。
  const openTaskByID = async (taskID: string) => {
    const generation = ++taskDetailEpoch.current
    try {
      const task = await api<DelegatedTask>(`/lumo/api/delegations/${encodeURIComponent(taskID)}`)
      if (generation !== taskDetailEpoch.current) return
      await showTaskRuns(task, generation)
    } catch (reason) { if (generation === taskDetailEpoch.current) setNotice(reason instanceof Error ? reason.message : String(reason)) }
  }
  const openChildTask = (child: TaskIntentFacts) => { void openTaskByID(child.id) }
	const closeTaskRuns = () => { ++taskDetailEpoch.current; setBusy(''); setRunsTask(null); setTaskRuns([]); setTaskAudit([]); setTaskCollaboration(null); setCollaborationError(''); setControlSession(''); closeEvidence() }
  const saveProfileTags = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!profileUserID || !profileReady || profilePending.current) return
    const generation = ++profileWriteEpoch.current
    const id = profileUserID
    profilePending.current = true
    setProfileBusy(true); setProfileNotice('')
    try {
      const result = await api<{ tags?: string[] }>(`/lumo/api/users/${encodeURIComponent(id)}/tags`, { method: 'PUT', body: JSON.stringify({ tags: splitCSV(profileTags) }) })
      if (generation !== profileWriteEpoch.current) return
      if (!Array.isArray(result.tags) || !result.tags.every(tag => typeof tag === 'string')) throw new Error('标签保存回执不完整，请核对后再继续。')
      setProfileTags(result.tags.join(', ')); setProfileNotice('人员标签已保存，后续意图分发会使用最新画像。')
      ++delegationPreviewEpoch.current; delegationPreviewInput.current = ''; setDelegationPreview(null)
    } catch (reason) { if (generation === profileWriteEpoch.current) setProfileNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { if (generation === profileWriteEpoch.current) { profilePending.current = false; setProfileBusy(false) } }
  }
	const toggleAgentPreset = async (preset: AgentPreset) => {
		const nextStatus = preset.status === 'active' ? 'disabled' : 'active'
		await run(`agent-preset-${preset.id}`, `Agent「${preset.name}」已${nextStatus === 'active' ? '启用' : '停用'}；新的委派匹配会立即遵循该状态。`, () =>
			api(`/lumo/api/agent-presets/${encodeURIComponent(preset.id)}`, { method: 'PATCH', body: JSON.stringify({ revision: preset.revision, status: nextStatus }) }),
		)
	}
  const refreshDashboard = async () => {
    const projectID = dashboard?.project?.id
    if (!projectID) throw new Error('项目详情不可用，请重新打开。')
    const generation = projectDetailEpoch.current
    const reading = ++dashboardReadEpoch.current
    try {
      const next = await api<Dashboard>(`/lumo/api/projects/${encodeURIComponent(projectID)}/dashboard`)
      if (generation !== projectDetailEpoch.current || reading !== dashboardReadEpoch.current || dashboardProjectID.current !== projectID) return
      if (next?.project?.id !== projectID) throw new Error('项目详情与所选项目不一致，请重新读取。')
      setDashboard(next)
      window.dispatchEvent(new Event(PROJECTS_CHANGED_EVENT))
    } catch (reason) {
      if (generation === projectDetailEpoch.current && reading === dashboardReadEpoch.current && reason instanceof ApiError && [401, 403, 404].includes(reason.status)) closeDashboard()
      throw reason
    }
  }
  const projectLifecycle = async (action: 'archive' | 'unarchive') => {
    const projectID = dashboard?.project?.id
    if (!projectID) throw new Error('项目详情不可用，请重新打开。')
    const generation = projectDetailEpoch.current
    setBusy(`project-${action}`); setNotice('')
    try {
      await api(`/lumo/api/projects/${encodeURIComponent(projectID)}/${action}`, { method: 'POST' })
      setNotice(action === 'archive' ? '项目已归档。' : '项目已恢复。')
      window.dispatchEvent(new Event(PROJECTS_CHANGED_EVENT))
      if (generation === projectDetailEpoch.current) closeDashboard()
      await load()
    } finally { setBusy('') }
  }
  useEffect(() => {
    const navigate = () => {
      const target = takeOperationsTarget()
      if (!target) return
      if (target.kind === 'area') { setArea(target.area) }
      else if (target.kind === 'task') { setArea('delivery'); void openTaskByID(target.id) }
      else { setArea('projects'); void openProject({ id: target.id }) }
    }
    navigate()
    window.addEventListener(OPERATIONS_TARGET_EVENT, navigate)
    return () => window.removeEventListener(OPERATIONS_TARGET_EVENT, navigate)
  }, [])
  const online = countOnline(data)
  const permissionDecisions = rowsOf<PermissionDecision>(governance?.permissions, 'decisions')
	const agentWorkerByPreset = new Map(agentWorkers.map(worker => [worker.worker_id.replace(/^agent:/u, ''), worker]))
	const agentRuntimeLabel = (preset: AgentPreset) => {
		const worker = agentWorkerByPreset.get(preset.id)
		if (!worker) return agentRuntimeError ? '执行态不可读取' : '执行态未上报'
		if (worker.runtime_status === 'not_reported') return '执行态未上报'
		return `执行态 ${worker.runtime_status ?? worker.status} · ${worker.active_tasks}/${worker.max_concurrency} 运行中`
	}
  if (data.deployment.mode === 'local') return <><LocalManagementPanel area={area} plugins={data.plugins} />{['local', 'delivery', 'engines'].includes(area) ? <DiffReviewPanel request={api} /> : null}</>
  return <div className="lumo-operations-content">
    {area === 'team-quality' && reviewActor ? <TeamQualityPanel request={api} actor={reviewActor} admin={organizationAllowed} /> : null}
    <div className="lumo-surface-actions"><BusyButton className="lumo-secondary" busy={loading} onClick={() => void load()}>重新读取</BusyButton></div>
    {notice ? <Notice error={notice.includes('失败') || notice.includes('unavailable')} close={() => setNotice('')}>{notice}</Notice> : null}
    {area === 'projects' && data.deployment.clusterReady && reviewActor ? <DailyBrief key={JSON.stringify([reviewActor.realm,reviewActor.userId])} request={api} actor={reviewActor} open={()=>setArea('progress')}/> : null}
    {area === 'progress' && data.deployment.clusterReady ? <>
      {reviewActor ? <PersonalInboxPanel key={`${reviewActor.realm}:${reviewActor.userId}`} request={api} actor={reviewActor} onOpen={id => { setArea('delivery'); void openTaskByID(id) }} /> : null}
      {reviewActor ? <AutomationManagementPanel key={`automation:${reviewActor.realm}:${reviewActor.userId}`} request={api} /> : null}
      <WorkforceProgressPanel request={api} onOpen={id => { setArea('delivery'); void openTaskByID(id) }} />
    </> : null}
    {area === 'operations' ? <>
    <DeploymentBanner deployment={data.deployment} />
    {data.deployment.clusterReady ? <ClusterNodesPanel request={api} /> : null}
    {data.deployment.clusterReady && platformAdmin ? <SchedulerClustersPanel request={api} /> : null}
    <div className="lumo-metric-grid"><Metric label="在线服务" value={`${online}/${Object.keys(data.services).length}`} note={loading ? '同步中' : '服务进程探活'} tone="mint" /><Metric label="Nacos 执行节点" value={String(data.cluster.nodes.length)} note={data.cluster.leader?.holder ?? '等待主节点'} /><Metric label="装配插件" value={String(data.plugins.length)} note="生效装配" /><Metric label="当前项目" value={String(data.projects.length)} note={data.generatedAt ? `同步 ${formatSync(data.generatedAt)}` : '尚未同步'} /></div>
    <div className="lumo-project-control-grid">
    <Section title="服务与调度" meta={data.generatedAt ? `进程探活 · 同步 ${formatSync(data.generatedAt)}` : '尚未同步'}><div className="lumo-service-grid">{Object.entries(data.services).map(([name, service], index) => <SpotlightCard className="lumo-service-card" index={index} key={name}><i className={service.ok ? 'online' : 'offline'} /><span><b>{localizedServiceName(name)}</b><small>{localizedServiceHealth(service)}</small></span><em>{service.ok ? '可达' : '不可达'}</em></SpotlightCard>)}</div><div className="lumo-inline-empty">服务卡片来自 /healthz 进程探活；Nacos 执行节点、调度集群心跳与受管桌面节点各自独立统计。</div>{data.cluster.nodes.length ? <div className="lumo-node-strip">{data.cluster.nodes.map(node => <span key={node.node_id}><i />{node.node_id}<small>{node.capacity ?? 0} 个名额</small></span>)}</div> : <div className="lumo-inline-empty">Nacos 调度目录暂时没有健康、已启用的执行节点。</div>}</Section>
    <Section title="提交调度任务" meta="调度放置 · 支持能力、驻留和队列约束"><form className="lumo-placement-form" onSubmit={scheduleTask}><label><span>任务 ID</span><input name="task_id" required placeholder="例如 report-2026-001" /></label><label><span>集群 ID</span><input name="cluster_id" placeholder="cluster-a" /></label><label><span>队列</span><input name="queue" defaultValue="default" /></label><label><span>优先级</span><input name="priority" type="number" defaultValue="0" /></label><label><span>截止时间戳</span><input name="deadline_ms" type="number" placeholder="可选，Unix ms" /></label><label><span>权重</span><input name="weight" type="number" min="1" defaultValue="1" /></label><label className="wide"><span>能力要求</span><input name="requires" placeholder="gpu=1, region=cn-east" /></label><label><span>数据驻留</span><input name="residency" placeholder="cn-east" /></label><label><span>避让节点</span><input name="avoid_nodes" placeholder="node-b, node-c" /></label><BusyButton type="submit" busy={busy === 'placement'} className="lumo-primary">提交调度</BusyButton></form>{placement ? <div className="lumo-placement-result"><div><b>{placement.state ?? '等待中'}</b><span>{placement.task_id} · {placement.node_id ?? '等待节点'} · 尝试 {placement.attempt ?? 0}{placement.preemption_requested_task_id ? ` · 已向 ${placement.preemption_requested_task_id} 请求抢占，等待其终态释放名额` : ''}</span></div><small>隔离令牌 {placement.fencing_token ?? '未分配'}</small><BusyButton className="lumo-secondary lumo-small" busy={busy === 'placement-refresh'} onClick={() => void refreshPlacement()}>刷新任务状态</BusyButton></div> : null}</Section>
    </div>
    </> : null}
    {area === 'projects' && data.deployment.clusterReady && reviewActor ? <ProjectPortfolio actor={reviewActor} request={api} open={(id, plan, node) => void openProject({id}, plan, node)}/> : null}
    {area === 'projects' ? <Section title="项目边界" meta={`${data.projects.length} 个`}><form className="lumo-inline-form" onSubmit={createProject}><label><span>新项目</span><input name="name" placeholder="项目名称" /></label><BusyButton type="submit" busy={busy === 'project'} className="lumo-primary">创建</BusyButton></form><ProjectDirectoryPanel request={api} actor={reviewActor} onOpen={id => void openProject({ id })} openingId={busy} refreshKey={data.generatedAt} /></Section> : null}
    {area === 'flows' ? <>
    <Section title="流程管理" meta={`${data.flows.length} 条`}><form className="lumo-flow-form" onSubmit={createFlow}><label><span>归属项目</span><select name="project" defaultValue="" aria-label="归属项目"><option value="" disabled>选择项目</option>{data.projects.map(project => <option key={project.id} value={project.id}>{project.name ?? project.id}</option>)}</select></label><label><span>流程名称</span><input name="name" placeholder="流程名称" /></label><BusyButton type="submit" busy={busy === 'flow'} disabled={data.projects.length === 0} className="lumo-primary">新建</BusyButton></form><div className="lumo-compact-list">{data.flows.length ? data.flows.map(flow => <div key={flow.id}><span><b>{flow.name ?? flow.id}</b><small>{flow.status === 'unknown' || !flow.status ? '未声明状态' : flow.status} · v{flow.version ?? 1}</small></span>{flow.status === 'draft' ? <BusyButton busy={busy === flow.id} className="lumo-small" onClick={() => void triggerFlow(flow, 'submit')}>提交审核</BusyButton> : flow.status === 'submitted' ? <BusyButton busy={busy === flow.id} className="lumo-small" onClick={() => void triggerFlow(flow, 'review')}>审核通过</BusyButton> : ['published', 'targeted'].includes(flow.status ?? '') ? <span className="lumo-flow-actions"><BusyButton busy={busy === flow.id} className="lumo-small" onClick={() => void triggerFlow(flow, 'run')}>试运行</BusyButton><BusyButton busy={busy === `flow-diff-${flow.id}`} disabled={(flow.version ?? 0) < 2} className="lumo-small lumo-secondary" onClick={() => void compareFlowVersions(flow)}>版本差异</BusyButton><BusyButton busy={busy === flow.id} className="lumo-small lumo-danger" onClick={() => void triggerFlow(flow, 'deprecate')}>停用</BusyButton></span> : flow.status === 'deprecated' ? <em>已停用</em> : <em>治理中</em>}</div>) : <Empty>还没有流程。流程从草稿开始，提交后进入治理审核。</Empty>}</div>{flowVersionDiff ? <div className="lumo-flow-version-diff"><header><span><b>流程版本对比</b><small>{flowVersionDiff.flow.name ?? flowVersionDiff.flow.id} · v{flowVersionDiff.previous.version} → v{flowVersionDiff.current.version} · 审核人 {flowVersionDiff.previous.reviewer || '未记录'} / {flowVersionDiff.current.reviewer || '未记录'}</small></span><button type="button" className="lumo-quiet" onClick={() => setFlowVersionDiff(null)} aria-label="关闭版本对比">×</button></header><ul>{flowVersionChanges(flowVersionDiff.previous.definition, flowVersionDiff.current.definition).map(change => <li key={change}>{change}</li>)}</ul><p>对比的是已发布不可变快照；草稿编辑不会改变此结果。</p></div> : null}</Section>
    {data.deployment.clusterReady ? <FlowManagementPanel request={api} projects={data.projects} refresh={refreshOverview} /> : null}
    <FlowRunsPanel flows={data.flows} />
    </> : null}
    {area === 'delivery' ? <>
    {data.deployment.clusterReady ? <AgentPresetEditor request={api} presets={agentPresets} refresh={refreshOverview} /> : null}
    <Section title="上下游任务协同" meta={governance?.features.ok ? '集群已就绪 · 意图、标签、有效技能交集' : '仅集群已就绪时开放跨用户委派'}><div className="lumo-delegation-layout"><form ref={delegationFormRef} className="lumo-delegation-form" onSubmit={previewDelegation} onChange={() => { ++delegationPreviewEpoch.current; delegationPreviewInput.current = ''; setDelegationPreview(null); setSelectedAssignee('') }}><label><span>任务标题</span><input name="title" placeholder="例如：华东客户合同复核" /></label><label className="wide"><span>工作意图</span><textarea name="intent" rows={3} required placeholder="描述交付结果、业务范围和约束，例如：跟进华东客户的合同复核并标出高风险条款。" /></label><label><span>项目边界</span><select name="project_id" defaultValue=""><option value="">不绑定项目</option>{data.projects.map(project => <option key={project.id} value={project.id}>{project.name ?? project.id}</option>)}</select></label><label><span>必须标签</span><input name="required_tags" placeholder="华东, 客户" /></label><label><span>必须技能</span><input name="required_skills" placeholder="合同复核" /></label><label><span>调度集群</span><input name="cluster_id" placeholder="cluster-a" /></label><label className="wide"><span>节点能力</span><input name="requires" placeholder="cpu, region=cn-east" /></label><label><span>优先级</span><input name="priority" type="number" defaultValue="0" /></label><label><span>数据驻留</span><input name="residency" placeholder="cn-east" /></label><BusyButton type="submit" busy={busy === 'delegation-preview'} className="lumo-primary">识别候选人</BusyButton></form><div className="lumo-delegation-preview">{delegationPreview ? <><div className="lumo-preview-head"><div><span className="lumo-inspector-label">匹配预览</span><b>{delegationPreview.candidates.filter(candidate => candidate.eligible).length} 个可分发对象</b></div><small>{delegationPreview.intent_terms.join(' · ') || '未提取词项'}</small></div><div className="lumo-inference"><span>识别标签：{delegationPreview.inferred_tags.join('、') || '无'}</span><span>识别技能：{delegationPreview.inferred_skills.join('、') || '无'}</span></div><div className="lumo-assignment-mode"><label><input type="checkbox" checked={assignmentMode === 'auto'} onChange={event => setAssignmentMode(event.target.checked ? 'auto' : 'manual')} /> <b>自动分发</b><span>按意图 · 标签 · 技能 · 当前负载选择</span></label><small>{assignmentMode === 'auto' ? '系统将在服务端再次计算候选集并写入审计理由。' : '手动指定仅可选择满足硬约束的候选人。'}</small></div><div className="lumo-candidate-list">{delegationPreview.candidates.slice(0, 8).map(candidate => <button type="button" disabled={!candidate.eligible} className={assignmentMode === 'manual' && selectedAssignee === candidate.worker_id ? 'selected' : ''} key={candidate.worker_id} onClick={() => { setSelectedAssignee(candidate.worker_id ?? candidate.user_id); setAssignmentMode('manual') }}><span><b>{candidate.display_name}</b><small>{candidate.user_id} · {candidate.active_tasks} 个进行中任务</small></span><em>{candidate.eligible ? `${candidate.score} · ${candidate.matched_tags.concat(candidate.matched_skills).join(' / ') || '可接收'}` : candidate.rationale[0] ?? '不满足条件'}</em></button>)}</div><BusyButton busy={busy === 'delegation'} disabled={assignmentMode === 'manual' ? !delegationPreview.candidates.some(candidate => candidate.eligible && candidate.worker_id === selectedAssignee) : !delegationPreview.candidates.some(candidate => candidate.eligible)} className="lumo-primary" onClick={() => void dispatchDelegation()}>{assignmentMode === 'auto' ? `自动分发${delegationPreview.candidates.find(candidate => candidate.eligible)?.display_name ? ` · 推荐 ${delegationPreview.candidates.find(candidate => candidate.eligible)?.display_name}` : ''}` : `确认分发给 ${delegationPreview.candidates.find(candidate => candidate.worker_id === selectedAssignee)?.display_name ?? '候选人'}`}</BusyButton></> : <div className="lumo-delegation-empty"><Glyph surface="operations" /><b>先描述任务，再生成可解释分发建议</b><p>系统只使用当前 realm 的启用用户、用户标签和已生效技能；没有满足交集时不会强行分发。</p></div>}</div></div><div className="lumo-task-tracker"><header><b>任务跟踪</b><span>{delegationError ? '请求未完成' : `${delegations.length} 条记录 · 30 秒同步`}</span></header>{delegations.length ? delegations.map(task => <div className="lumo-task-row" key={task.id}><span className="lumo-task-state"><i className={task.state === 'COMPLETED' ? 'done' : task.state === 'FAILED' || task.state === 'BLOCKED' ? 'bad' : 'live'} />{localizedTaskDisplayState(task)}</span><span className="lumo-task-main"><b>{task.title}</b><small>{task.assignee_name ?? task.assignee_user_id} · {task.selected_skills.join(' / ') || '意图匹配'} · {task.assigned_node_id ?? '等待节点'}</small></span><em>{task.updated_at ? formatSync(task.updated_at) : '刚刚'}</em>{['ASSIGNED', 'QUEUED', 'RUNNING'].includes(task.state) ? <BusyButton busy={busy === `task-${task.id}`} className="lumo-small lumo-danger" onClick={() => void cancelTask(task)}>取消任务</BusyButton> : task.state === 'CANCELLING' ? <em>取消中，等待执行节点确认</em> : null}</div>) : <Empty>{delegationError || '还没有委派任务。识别候选人后，系统会保留委派、技能快照和节点调度状态。'}</Empty>}</div></Section>
    <Section title="人员画像" meta="标签直接参与意图分发与负载排序"><div className="lumo-profile-layout">{directory.length ? <form className="lumo-profile-form" onSubmit={saveProfileTags}><label><span>人员</span><select value={profileUserID} onChange={event => setProfileUserID(event.target.value)}>{directory.map(user => <option value={user.id} key={user.id}>{user.display_name} · {user.id}</option>)}</select></label><label className="wide"><span>标签</span><input disabled={profileBusy || !profileReady} value={profileTags} onChange={event => setProfileTags(event.target.value)} placeholder="华东, 合同, 客户成功" /></label><BusyButton type="submit" busy={profileBusy} disabled={!profileReady} className="lumo-primary">保存标签</BusyButton><button type="button" className="lumo-button lumo-secondary" disabled={profileBusy} onClick={() => setProfileRetry(value => value + 1)}>重新读取标签</button>{profileNotice ? <small className="lumo-form-note">{profileNotice}</small> : null}</form> : <div className="lumo-profile-empty"><b>{directoryError ? '人员目录请求失败' : '人员目录不可用'}</b><span>{directoryError || '只有集群已就绪且当前身份具备 task:delegate 权限时，才能编辑人员画像。'}</span></div>}<div className="lumo-profile-hint"><span>分发判定</span><b>标签硬约束 + 技能交集 + 当前负载</b><small>保存后立即影响下一次预览；已经分发的任务保留当时的技能快照与匹配理由，便于审计。</small></div></div></Section>
    <Section title="专家运行管理" meta={agentPresetError ? '专家目录不可用' : `${agentPresets.length} 个专家 · 配置与运行态分离`} actions={<button type="button" className="lumo-button lumo-secondary" onClick={() => openSurface('skillhub')}>前往技能中心新建专家</button>}><div className="lumo-agent-preset-layout directory"><div className="lumo-table-list">{agentPresets.length ? agentPresets.map(preset => <div key={preset.id}><span><b>{preset.name}</b><small>{preset.provider} · {preset.model_ref} · {agentOutputProfileLabel(preset.output_profile)} · v{preset.version} · 所有者 {preset.owner_user_id}{preset.project_id ? ` · 项目 ${preset.project_id}` : ' · 全 Realm'}</small></span><em>{preset.status === 'active' ? `启用 · ${preset.max_concurrency} 并发 · ${agentRuntimeLabel(preset)}` : `已停用 · ${agentRuntimeLabel(preset)}`}</em><BusyButton className={preset.status === 'active' ? 'lumo-danger lumo-small' : 'lumo-secondary lumo-small'} busy={busy === `agent-preset-${preset.id}`} onClick={() => void toggleAgentPreset(preset)}>{preset.status === 'active' ? '停用' : '启用'}</BusyButton></div>) : <Empty>{agentPresetError || '尚未创建专家。普通成员只能看到自己拥有的专家。'}</Empty>}</div></div></Section>
    </> : null}
    {area === 'permissions' ? <Section title="权限诊断" meta="Realm ∩ Project ∩ Space · 未知边界默认拒绝"><p className="lumo-form-hint">这里展示当前登录身份的有效权限和判定依据；用户角色分配在“用户管理”中维护。</p><div className="lumo-compact-list">{governance?.permissions?.ok ? permissionDecisions.map(decision => <div key={decision.action}><span><b>{decision.action}</b><small>{decision.reason}</small></span><em>{decision.allowed ? `允许 · ${decision.matched_policies.join(' + ')}` : '拒绝'}</em></div>) : <Empty>{governance?.permissions?.error || '权限策略版本尚未部署；当前不会将其伪装为空权限。'}</Empty>}</div></Section> : null}
    {area === 'token-usage' && reviewActor && (platformAdmin || organizationAllowed) ? <><TokenUsagePanel key={JSON.stringify([reviewActor.realm, reviewActor.userId, platformAdmin])} platformAdmin={platformAdmin} realm={platformAdmin ? undefined : reviewActor.realm} />{platformAdmin ? <ModelOperationsPanel key={`${reviewActor.realm}:${reviewActor.userId}`} request={api} actor={reviewActor} platformAdmin={platformAdmin} /> : null}</> : null}
    {area === 'recovery' && organizationAllowed && data.deployment.clusterReady ? <RecoveryWorkflowPanel request={api} /> : null}
    {area === 'storage' && organizationAllowed && data.deployment.clusterReady ? <StorageQuotaPanel request={api} /> : null}
    {area === 'delivery' ? <>
    <DiffReviewPanel request={api} />
    <AcpSessionSection />
    {runTreeEnabled() ? <Section title="运行树" meta="任务 → 运行 → 子 Agent · 实时"><RunTreePanel tasks={delegations} showRuns={showTaskRuns} /></Section> : <Section title="任务执行视图" meta="Task → 当前 Run 投影 · 非子 Agent 运行树"><OrchestrationTopology tasks={delegations} busy={busy} cancel={cancelTask} retry={retryTask} reassign={reassignTask} showRuns={showTaskRuns} /></Section>}
    {runsTask ? <Section title={`执行详情 · ${runsTask.title}`} meta={`${taskRuns.length} 次不可变 Run · ${taskCollaboration?.summary.total ?? 0} 个子任务`} actions={<BusyButton className="lumo-secondary lumo-small" onClick={closeTaskRuns}>关闭</BusyButton>}>
      <TaskIntentContractPanel task={taskCollaboration?.task ?? runsTask} />
      <TaskProgressPanel key={runsTask.id} request={api} taskID={runsTask.id} />
      <TaskCollaboratorsPanel request={api} taskID={runsTask.id} />
      <TaskCollaborationPanel progress={taskCollaboration} error={collaborationError} label={localizedTaskState} open={openChildTask} />
      <div className="lumo-compact-list">{taskRuns.length ? taskRuns.map(run => <div key={run.id}><span><b>尝试 {run.attempt} · {localizedTaskState(run.state)}</b><small>{run.worker_id} · {run.assigned_node_id ?? '等待节点'}{run.last_error ? ` · ${run.last_error}` : ''}</small></span><em>{run.ended_at ? `结束 ${formatSync(run.ended_at)}` : run.started_at ? `开始 ${formatSync(run.started_at)}` : formatSync(run.created_at)}</em>{run.session_ref ? <BusyButton className="lumo-secondary lumo-small" onClick={() => setControlSession(current => current === run.session_ref ? '' : (run.session_ref ?? ''))}>会话控制</BusyButton> : null}<BusyButton className="lumo-secondary lumo-small" busy={evidenceBusy === run.id} onClick={() => void loadRunEvidence(runsTask, run.id)}>查看证据</BusyButton></div>) : <Empty>该任务尚未生成 Run；创建新尝试时会保留旧调度记录。</Empty>}</div>
      {taskRuns.filter(run => run.state === 'COMPLETED' && !taskRuns.some(other => other.attempt > run.attempt)).map(run => <RunReviewPanel<DelegatedTask> key={`${reviewActor?.realm}:${reviewActor?.userId}:${runsTask.id}:${run.id}`} request={api} actor={reviewActor} taskID={runsTask.id} projectID={runsTask.project_id} run={run} workers={agentWorkers} workersError={agentRuntimeError} onOpen={task => void showTaskRuns(task)} />)}
      {runEvidence ? <TaskEvidencePanel taskID={runsTask.id} request={api} actor={reviewActor} run={taskRuns.find(run => run.id === runEvidence.runID)} runID={runEvidence.runID} result={runEvidence.result} error={evidenceError} busy={evidenceBusy !== ''} label={localizedTaskState} close={closeEvidence} /> : null}
      {controlSession ? <SessionControlPanel request={api} sessionRef={controlSession} close={() => setControlSession('')} /> : null}
      <div className="lumo-compact-list"><header><b>操作审计</b><span>{taskAudit.length} 条</span></header>{taskAudit.length ? taskAudit.map(event => <div key={event.id}><span><b>{event.event}</b><small>{event.actor} · {Object.entries(event.detail).map(([key, value]) => `${key}=${String(value)}`).join(' · ') || '无额外详情'}</small></span><em>{formatSync(event.created_at)}</em></div>) : <Empty>尚无可显示的控制操作。</Empty>}</div>
    </Section> : null}
    </> : null}
    {['users', 'departments', 'roles'].includes(area) && organizationAllowed && data.deployment.clusterReady ? <OrganizationManagement view={area as 'users' | 'departments' | 'roles'} /> : null}
    {dashboard ? <div hidden={area==='delivery'}><DashboardSheet key={JSON.stringify([dashboard.project?.id,reviewActor?.realm,reviewActor?.userId])} data={dashboard} clusterReady={data.deployment.clusterReady || data.deployment.mode === 'standalone'} close={closeDashboard} refresh={refreshDashboard} lifecycle={projectLifecycle}
      target={dashboardTarget} workActor={data.deployment.clusterReady ? reviewActor : null} onOpenTask={id=>{setArea('delivery');void openTaskByID(id)}}
      analyze={bridge ? prompt=>{if(bridge!==nativeConversationBridge)return;bridge.setDraft([bridge.getDraft(),prompt].filter(Boolean).join('\n\n'));window.dispatchEvent(new CustomEvent(CLOSE_EVENT))} : undefined}/></div> : null}
    {dashboard && area==='delivery' ? <button type="button" className="lumo-button lumo-secondary" onClick={()=>{closeTaskRuns();setArea('projects')}}>返回项目 · {dashboard.project?.name}</button> : null}
  </div>
}

function useThemeRegistry(): ThemeRegistryState {
  return useSyncExternalStore(subscribeThemeRegistry, getThemeRegistryState, getThemeRegistryState)
}

/** 当前主题名对应的视觉身份（surface / emphasis / effects），供 Workbench 根元素以
 * data-* 暴露给 CSS 做按主题分支。活动主题变化时重读身份并触发重渲染；第三方皮肤
 * （如 dsh-dream-skin）未登记视觉身份时回退到默认身份。 */
function useActiveThemeIdentity(): { surface: string; emphasis: string; effects: string } {
  const { activeId } = useThemeRegistry()
  const identity = LUMO_THEME_IDENTITY[activeId as LumoThemeId] ?? LUMO_THEME_IDENTITY[LUMO_DEFAULT_THEME]
  return { surface: identity.surface, emphasis: identity.emphasis, effects: identity.effects }
}

function WorkbenchNavigation({ wide }: { wide: boolean }) {
  const bridge = useNativeConversationBridge()
  return <SidebarNavigation wide={wide} bridge={bridge} />
}

function NativeExpertSkills({ onClose }: { onClose: () => void }) {
  const identity = useActiveThemeIdentity()
  return <section className="lumo-workbench lumo-native-workbench" data-lumo-surface={identity.surface} data-lumo-emphasis={identity.emphasis} data-lumo-effects={identity.effects} data-lumo-view="skillhub" aria-label="专家与技能">
    <div className="lumo-workbench-main"><main><SkillHubSurface onClose={onClose} /></main></div>
  </section>
}

function Workbench({ surface, close, select, commandOpen, toggleCommand }: { surface: Surface; close: () => void; select: (surface: Surface) => void; commandOpen: boolean; toggleCommand: () => void }) {
  const ref = useRef<HTMLElement>(null)
  const meta = surfaceMeta[surface]
  const bridge = useNativeConversationBridge()
  const identity = useActiveThemeIdentity()
  const [localMode, setLocalMode] = useState(false)
  useEffect(() => {
    void api<{ deployment: DeploymentState }>('/lumo/api/overview')
      .then(data => setLocalMode(data.deployment.mode === 'local'))
      .catch(() => setLocalMode(false))
  }, [])
  const primaryNavigation = navigationSurfaces(localMode)
  const available = availableSurfaces(localMode).filter(item => item !== 'operations')
  useFocusTrap(ref, !commandOpen)
  // 各工作区共用同一只滚动容器。若不在切换时归零，从长页面（尤其协作空间、项目）
  // 进入另一页会直接落到页面中段，连标题、事实摘要和返回入口都看不到。
  useEffect(() => {
    const main = ref.current?.querySelector<HTMLElement>(':scope > .lumo-workbench-main > main')
    if (main !== undefined && main !== null) main.scrollTop = 0
  }, [surface])
  return <div className="lumo-backdrop"><section ref={ref} tabIndex={-1} className="lumo-workbench" data-lumo-surface={identity.surface} data-lumo-emphasis={identity.emphasis} data-lumo-effects={identity.effects} data-lumo-view={surface} role="dialog" aria-modal="true" aria-label={`${meta.label}工作台`}>
    <WorkbenchRail surface={surface} available={primaryNavigation} select={select} />
    <div className="lumo-workbench-main"><header className="lumo-workbench-header"><div className="lumo-header-location"><span>Lumo 工作台</span><i>›</i><b>{meta.label}</b><small>{meta.eyebrow}</small></div></header><main>{surface === 'agents' ? <RoleRoomSurface onClose={close} /> : surface === 'computer' ? <ComputerUsePanel onClose={close} /> : surface === 'collaboration' ? <CollaborationSurface onClose={close} bridge={bridge} handOffDelegationGoal={handOffDelegationGoal} /> : surface === 'knowledge' ? <KnowledgeSurface onClose={close} /> : surface === 'skills' ? <SkillsSurface onClose={close} /> : surface === 'connectors' ? <ConnectorsSurface onClose={close} /> : surface === 'design' ? <OpenDesignSurface onConversationStart={close} bridge={bridge} takeCreativeSeed={takeCreativeSeed} /> : surface === 'presentation' ? <PresentationSurface onConversationStart={close} bridge={bridge} takeCreativeSeed={takeCreativeSeed} /> : surface === 'market' || surface === 'operations' ? <MarketSurface onClose={close} initialArea={surface === 'operations' ? (pendingDelegationGoal ? 'delivery' : 'projects') : undefined} renderOperations={(area, setArea) => <OperationsSurface area={area} setArea={setArea} />} renderSurface={target => target === 'skills' ? <SkillsSurface onClose={close} /> : target === 'connectors' ? <ConnectorsSurface onClose={close} /> : target === 'skillhub' ? <SkillHubSurface onClose={close} /> : target === 'agents' ? <RoleRoomSurface onClose={close} /> : <AccountSurface onClose={close} />} /> : surface === 'skillhub' ? <SkillHubSurface onClose={close} /> : <AccountSurface onClose={close} />}</main><footer className="lumo-workbench-footer"><span>在对话中输入 /design 或 /ppt，开始创作</span><span>Esc 返回对话</span></footer></div>
    <CommandPalette open={commandOpen} surface={surface} available={available} select={select} close={toggleCommand} />
  </section></div>
}

export function LumoOverlay(_props: OverlayProps) {
  // The native DSH conversation owns the main screen. Lumo's project controls
  // and OpenDesign dock are injected into that live composer; this overlay is
  // now an on-demand operations workbench rather than a full-screen takeover.
  const [surface, setSurface] = useState<Surface | null>(() => querySurface())
  const [commandOpen, setCommandOpen] = useState(false)
  const [desktopTasks, setDesktopTasks] = useState(false)
  const openerRef = useRef<HTMLElement | null>(null)
  const openedRef = useRef(surface !== null)
  const captureOpener = () => {
    if (openedRef.current) return
    const active = document.activeElement
    openerRef.current = active instanceof HTMLElement ? active : null
    openedRef.current = true
  }
  useEffect(() => {
    if (surface !== null || desktopTasks) return
    if (openedRef.current && openerRef.current?.isConnected) openerRef.current.focus()
    openerRef.current = null
    openedRef.current = false
  }, [surface, desktopTasks])
  useEffect(() => {
    const open = (event: Event) => { if (!allowWorkbenchNavigation()) { event.preventDefault(); return }; const next = (event as CustomEvent<Surface>).detail; captureOpener(); setDesktopTasks(false); setSurface(next); setQuerySurface(next) }
    const closeWorkbench = (event?: Event) => { if (!allowWorkbenchNavigation()) { event?.preventDefault(); return }; setDesktopTasks(false); setSurface(null); setQuerySurface(null) }
    const key = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        captureOpener()
        setDesktopTasks(false)
        setSurface(current => current ?? 'knowledge')
        setCommandOpen(current => !current)
      } else if (event.key === 'Escape') { if (commandOpen) setCommandOpen(false); else closeWorkbench() }
    }
    window.addEventListener(OPEN_EVENT, open); window.addEventListener(CLOSE_EVENT, closeWorkbench); window.addEventListener('keydown', key)
    const stopPetSurface = registerDesktopPetSurface(window, target => {
      if (!window.dispatchEvent(new CustomEvent(CLOSE_EVENT, { cancelable: true }))) return
      if (target === 'tasks') { captureOpener(); setCommandOpen(false); setDesktopTasks(true) }
    })
    return () => { stopPetSurface(); window.removeEventListener(OPEN_EVENT, open); window.removeEventListener(CLOSE_EVENT, closeWorkbench); window.removeEventListener('keydown', key) }
  }, [commandOpen])
  const close = () => { if (allowWorkbenchNavigation()) { setSurface(null); setQuerySurface(null) } }
  const select = (next: Surface) => { if (allowWorkbenchNavigation()) { setSurface(next); setQuerySurface(next) } }
  const toggleCommand = () => setCommandOpen(current => !current)
  return <ClickSpark>{desktopTasks ? <DesktopPetTasks onClose={() => window.dispatchEvent(new CustomEvent(CLOSE_EVENT))} /> : surface === null ? null : <Workbench surface={surface} close={close} select={select} commandOpen={commandOpen} toggleCommand={toggleCommand} />}</ClickSpark>
}

/** 原生 `/` 触发源的最小结构投影；同样不把 ui-input-trigger 的源码项目拉进本包。 */
interface LumoCommandClaim { token: string; hint?: string; submit(args: string): Promise<{ kind: 'success' | 'error'; text?: string }> }
type LumoPickOutcome = { claim: LumoCommandClaim } | undefined
interface LumoInputTriggerSource {
  trigger: '/'
  name: string
  order?: number
  candidates(session: unknown, req: { query: string }): Promise<ReadonlyArray<{ name: string; description?: string }>>
  onPick(pick: { candidate: { name: string } }): LumoPickOutcome
  matchEnter(session: unknown, line: string): Promise<LumoPickOutcome>
}
interface LumoInputTriggerService { registerSource(source: LumoInputTriggerSource): () => void }

/**
 * `ctx.sessions` 的最小投影：只用到「当前会话 id」。无会话时为 undefined
 * （见 ui-conversation 的 `sessions.list.getSnapshot().current`）。
 */
interface LumoHostSessions {
  list: { getSnapshot(): { current?: string | null } }
}

/**
 * `ctx.modelDirectories` 的最小投影。`directoryFor` 返回该会话共享的模型目录
 * （与 /model 弹窗同一份状态），其 store 快照的 `current` 即生效模型——未显式
 * 选过时它已经回落到目录默认值，目录尚未加载完则为 null。未知会话会抛错，
 * 由 resolveHostModel 的 try/catch 兜住并退回手填字段。
 */
interface LumoHostModelDirectories {
  directoryFor(sessionId: string): { store: { getSnapshot(): { current?: { provider?: string; model?: string } | null } } }
}

function creativeCommandClaim(name: string): LumoCommandClaim | undefined {
  const command = lumoCreativeCommands.find(item => item.name === name)
  if (command === undefined) return undefined
  return {
    token: `/${command.name}`,
    hint: `${command.label} · 可附上创作意图后回车`,
    submit: async (args: string) => {
      openCreativeSurface({ kind: command.kind, brief: args.trim() })
      return { kind: 'success' }
    },
  }
}

export const lumoCreativeCommandSource: LumoInputTriggerSource = {
  trigger: '/',
  name: 'lumo',
  order: 1,
  async candidates(_session, { query }) {
    return lumoCreativeCommands.filter(item => item.name.startsWith(query)).map(item => ({ name: item.name, description: `${item.label} · ${item.description}` }))
  },
  onPick({ candidate }) {
    const claim = creativeCommandClaim(candidate.name)
    return claim === undefined ? undefined : { claim }
  },
  async matchEnter(_session, line) {
    const match = line.trim().match(/^\/([a-z-]+)(?:\s|$)/u)
    const claim = match === null ? undefined : creativeCommandClaim(match[1]!)
    return claim === undefined ? undefined : { claim }
  },
}

export const inject = ['slots', 'theme']
export function apply(ctx: ClientContext): void {
  // Cordis rc.12 exposes Context.root as a global symbol. Looking up the old
  // string property throws before any menus or themes can be registered.
  // Older runtimes without this symbol can still deduplicate a replay on ctx.
  const root = Reflect.get(ctx, Symbol.for('cordis.root')) ?? ctx
  const roots = activeClientRoots()
  if (roots.has(root)) return
  roots.add(root)
  ctx.effect(() => () => { roots.delete(root) }, 'lumo-ui: singleton client mount')
  if (typeof window !== 'undefined') ctx.effect(() => installAnchoredOverlayFallback(window), 'lumo-ui: CSS anchor compatibility')
  ctx.inject(['connection'], scope => {
    scope.effect(() => installEnvironmentConnection(scope.get('connection') as unknown as EnvironmentConnection), 'lumo-ui: native connection state')
  })
  ctx.inject(['workspaces', 'uiWorkspace'], projectCtx => {
    projectCtx.effect(() => installAgentProjectServices({ workspaces: projectCtx.get('workspaces'), uiWorkspace: projectCtx.get('uiWorkspace') } as AgentProjectServices), 'lumo-ui: agent project selection')
  })
  if (typeof window !== 'undefined' && (window as Window & { __LUMO_DESKTOP__?: boolean }).__LUMO_DESKTOP__ === true) {
    ctx.inject(['sessions', 'workspaces', 'conversation', 'uiWorkspace', 'layout'], (desktopCtx) => {
      const services = Object.fromEntries(['sessions', 'workspaces', 'conversation', 'uiWorkspace', 'layout'].map(name => [name, desktopCtx.get(name)]))
      if (Object.values(services).some(service => service === undefined)) return
      // Read the optional public upload service when it appears; text sending
      // remains available while an attachment provider is still loading.
      Object.defineProperty(services, 'fileUpload', { get: () => desktopCtx.get('fileUpload') })

      // Wait for workspaces and sessions to reach 'ready' phase before installing the bridge.
      // Desktop pet operations require these services to be fully initialized to list workspaces
      // and route messages to sessions.
      desktopCtx.effect(() => {
        const checkAndInstall = (): (() => void) => {
          const ws = services.workspaces.list.getSnapshot()
          const sess = services.sessions.list.getSnapshot()

          if (ws.phase === 'ready' && sess.phase === 'ready') {
            return installDesktopPetBridge(window, services as unknown as DesktopPetServices)
          }

          // Subscribe to both services and install once both are ready
          const unsubscribers: Array<(() => void) | undefined> = []

          const tryInstall = (): void => {
            const ws = services.workspaces.list.getSnapshot()
            const sess = services.sessions.list.getSnapshot()
            if (ws.phase === 'ready' && sess.phase === 'ready') {
              unsubscribers.forEach(unsub => unsub?.())
              const dispose = installDesktopPetBridge(window, services as unknown as DesktopPetServices)
              // Replace the subscription cleanup with the bridge disposal
              unsubscribers.length = 0
              unsubscribers.push(dispose)
            }
          }

          if (services.workspaces.list.subscribe) {
            unsubscribers.push(services.workspaces.list.subscribe(tryInstall))
          }
          if (services.sessions.list.subscribe) {
            unsubscribers.push(services.sessions.list.subscribe(tryInstall))
          }

          return () => { unsubscribers.forEach(unsub => unsub?.()) }
        }

        return checkAndInstall()
      }, 'lumo-ui: desktop pet messaging')
    })
  }
  if (typeof window !== 'undefined') ctx.inject(['sessions', 'layout'], (computerCtx) => {
    const sessions = computerCtx.get('sessions')
    const layout = computerCtx.get('layout')
    if (sessions === undefined || layout === undefined) return
    computerCtx.effect(() => installComputerUseServices(window, { sessions, layout } as unknown as ComputerUseClientServices), 'lumo-ui: current conversation computer controls')
  })
  installLumoThemes(ctx)
  installNativeWorkbench(ctx, WorkbenchNavigation, NativeExpertSkills)
  // 通过公开品牌槽统一展开和收起状态的名称与图标。
  ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register(
    { name: 'sidebar.brand.mark' },
    ({ size }: { size: number }) => <img src="/branding/logo.png" width={size} height={size} alt="" />,
  ))
  ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register(
    { name: 'sidebar.brand.name' },
    () => <span className="lumo-sidebar-brand-name">Lumo</span>,
  ))
  // 侧边栏底部的登录态。用外壳公开的 `sidebar.footer.action` 槽（list、两种栏宽都渲染、
  // 排在「设置」之上），而不是挤进 `sidebar.navigation` —— 那个槽是工作区入口的座位。
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register(
    { name: 'sidebar.footer.action', id: 'lumo-identity', order: 1000, label: '登录身份' },
    SidebarIdentityChip,
  ))
  ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'lumo-management', label: '管理工作台', order: 80 }, SettingsManagement))
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({ name: 'sidebar.footer.action', id: 'lumo-environment', order: 990, label: '环境与连接' }, EnvironmentEntry))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'lumo-platform', order: 100 }, LumoOverlay))

  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register(
    { name: 'conversation.input.dock', id: 'lumo-native-skill-bridge', order: 20, label: 'Lumo 原生技能桥' },
    OpenDesignDock,
  ))
  // 创作入口收进原生 `/` 命令菜单：inputTriggers 由上游 ui-input-trigger 提供，
  // 用 ctx.inject 等它就绪，避免和它的装配顺序耦合。
  ctx.inject(['inputTriggers'], (triggerCtx) => {
    const inputTriggers = triggerCtx.get('inputTriggers') as LumoInputTriggerService | undefined
    if (inputTriggers === undefined) return
    triggerCtx.effect(() => inputTriggers.registerSource(lumoCreativeCommandSource), 'lumo-ui: creative slash commands')
  })
  // 创建 / 编辑专家沿用「宿主当前选中的模型」：sessions 给出当前会话，modelDirectories
  // 给出该会话解析后的生效模型。Surface 拿不到 ctx，所以在这里把解析器挂到模块级变量上
  // （见 hostModelResolver 的说明）。与 inputTriggers 同理用 ctx.inject 等这两个服务就绪，
  // 避免和它们的装配顺序耦合；任一缺失时解析器保持 undefined，表单会自动退回手填字段。
  ctx.inject(['sessions', 'modelDirectories'], (modelCtx) => {
    const sessions = modelCtx.get('sessions') as LumoHostSessions | undefined
    const modelDirectories = modelCtx.get('modelDirectories') as LumoHostModelDirectories | undefined
    if (sessions === undefined || modelDirectories === undefined) return
    hostModelResolver = () => {
      const sessionId = sessions.list.getSnapshot().current
      if (sessionId === undefined || sessionId === null) return undefined
      const current = modelDirectories.directoryFor(sessionId).store.getSnapshot().current
      if (current === undefined || current === null) return undefined
      const provider = String(current.provider ?? '').trim()
      const model = String(current.model ?? '').trim()
      return provider === '' || model === '' ? undefined : { provider, model }
    }
    modelCtx.effect(() => () => { hostModelResolver = undefined }, 'lumo-ui: host model selection bridge')
  })
}
