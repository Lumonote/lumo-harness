import { localizedTaskState } from './task-labels.ts'
import { OrganizationManagement, type DirectoryUser } from './organization-management.tsx'
import { visiblePoll } from './visible-poll.ts'
import { DiffReviewPanel } from './diff-review-panel.tsx'
import { selectCurrentProject } from './project-selection.ts'
import type { Surface, Row, Overview, AuthAccount } from './surface-types.ts'
import { ApiError, api, optionalApi } from './api.ts'
import { CLOSE_EVENT, openSurface } from './surface-navigation.ts'
import { Glyph, BusyButton, Section, Empty, Notice, formatSync } from './surface-shell.tsx'
import { LocalManagementPanel } from './local-management-panel.tsx'
import { RunTreePanel, runTreeEnabled } from './run-tree-panel.tsx'
import { AcpSessionSection } from './acp-session-panel.tsx'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  AgentPresetEditor,
  agentOutputProfileLabel,
  FlowManagementPanel,
  TaskIntentContractPanel,
  TaskCollaborationPanel,
  TaskEvidencePanel,
  SessionControlPanel,
  type AgentPreset,
  type TaskIntentFacts,
  type TaskResultFacts,
  type TaskCollaborationFacts,
} from './cluster-panels.tsx'
import { ModelOperationsPanel } from './model-operations-panel.tsx'
import { TeamQualityPanel } from './team-quality-panel.tsx'
import { TokenUsagePanel } from './token-usage-panel.tsx'
import { ProjectDirectoryPanel } from './project-directory-panel.tsx'
import { ProjectPortfolio } from './project-portfolio.tsx'
import { DashboardSheet, type Dashboard } from './project-dashboard.tsx'
import { WorkforceProgressPanel } from './workforce-progress-panel.tsx'
import { TaskWorkPanel } from './task-work-panel.tsx'
import { AutomationManagementPanel } from './automation-management-panel.tsx'
import { DailyBrief } from './daily-brief.tsx'
import { PersonalInboxPanel } from './personal-inbox-panel.tsx'
import { OPERATIONS_TARGET_EVENT, PROJECTS_CHANGED_EVENT, takeOperationsTarget, type OperationsArea } from './operations-navigation.ts'
import { RunReviewPanel, type ReviewActor } from './run-review-panel.tsx'
import { RecoveryWorkflowPanel } from './recovery-workflow-panel.tsx'
import { FlowRunsPanel, flowVersionChanges, type FlowDefinition } from './flow-runs-panel.tsx'
import { StorageQuotaPanel } from './storage-quota-panel.tsx'
import { isActiveConversation, useNativeConversationBridge } from './conversation-dock.tsx'
import { emptyOverview, rowsOf, type GovernanceSnapshot } from './management-data.ts'
import { OrchestrationTopology, localizedTaskDisplayState, type DelegatedTask } from './orchestration-topology.tsx'
import { SchedulerPanel, type Placement } from './scheduler-panel.tsx'

interface FlowVersionSnapshot { flow_id: string; version: number; reviewer: string; definition: FlowDefinition }
interface FlowVersionDiff { flow: Row; previous: FlowVersionSnapshot; current: FlowVersionSnapshot }

interface DelegationCandidate { user_id: string; worker_id: string; worker_kind?: 'human' | 'agent'; agent_ref?: string; display_name: string; department_id?: string; tags: string[]; skills: string[]; matched_tags: string[]; matched_skills: string[]; score: number; confidence_band?: 'AUTO' | 'SUGGESTED' | 'MANUAL'; score_breakdown?: Record<string, unknown>; score_weights?: Record<string, number>; active_tasks: number; eligible: boolean; rationale: string[] }
interface DelegationPreview { title?: string; intent: string; project_id?: string; required_tags: string[]; required_skills: string[]; intent_terms: string[]; inferred_tags: string[]; inferred_skills: string[]; candidates: DelegationCandidate[] }

interface DelegationCreated { task?: DelegatedTask; run?: { id: string; state: string; worker_id: string; attempt: number }; id?: string; title?: string; state?: string }
interface TaskRun { id: string; attempt: number; worker_id: string; session_ref?: string; scheduler_task_id?: string; assigned_node_id?: string; state: string; failure_kind?: string; last_error?: string; started_at?: string; ended_at?: string; created_at: string }
interface TaskAuditEvent { id: string; event: string; actor: string; detail: Record<string, unknown>; created_at: string }
interface PermissionDecision { allowed: boolean; action: string; reason: string; matched_policies: string[] }
interface WorkerProfile { worker_id: string; worker_kind: 'human' | 'agent'; display_name: string; status: string; runtime_status?: string; runtime_updated_at?: string; active_tasks: number; load: number; max_concurrency: number; eligible: boolean }
type AssignmentMode = 'auto' | 'manual'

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
export function handOffDelegationGoal(goal: string, surface: Surface): void {
  pendingDelegationGoal = goal
  openSurface(surface)
}
function takeDelegationGoal(): string {
  const goal = pendingDelegationGoal
  pendingDelegationGoal = ''
  return goal
}

export function hasDelegationGoal(): boolean {
  return pendingDelegationGoal !== ''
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

export function OperationsSurface({ area, setArea }: { area: OperationsArea; setArea: (area: OperationsArea) => void }) {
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
    {area === 'operations' ? <SchedulerPanel data={data} platformAdmin={platformAdmin} loading={loading} busy={busy}
      scheduleTask={scheduleTask} placement={placement} refreshPlacement={refreshPlacement} /> : null}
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
    {runTreeEnabled() ? <Section title="运行树" meta="任务 → 运行 → 子 Agent · 实时"><RunTreePanel
      key={JSON.stringify([reviewActor?.realm, reviewActor?.userId])}
      tasks={delegations} showRuns={showTaskRuns} busy={busy}
      cancel={cancelTask} retry={retryTask} reassign={reassignTask}
    /></Section> : <Section title="任务执行视图" meta="Task → 当前 Run 投影 · 非子 Agent 运行树"><OrchestrationTopology tasks={delegations} busy={busy} cancel={cancelTask} retry={retryTask} reassign={reassignTask} showRuns={showTaskRuns} /></Section>}
    {runsTask ? <Section title={`执行详情 · ${runsTask.title}`} meta={`${taskRuns.length} 次不可变 Run · ${taskCollaboration?.summary.total ?? 0} 个子任务`} actions={<BusyButton className="lumo-secondary lumo-small" onClick={closeTaskRuns}>关闭</BusyButton>}>
      <TaskIntentContractPanel task={taskCollaboration?.task ?? runsTask} />
      <TaskWorkPanel request={api} taskID={runsTask.id} actor={data.deployment.clusterReady ? reviewActor : null} />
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
      analyze={bridge ? prompt=>{if(!isActiveConversation(bridge))return;bridge.setDraft([bridge.getDraft(),prompt].filter(Boolean).join('\n\n'));window.dispatchEvent(new CustomEvent(CLOSE_EVENT))} : undefined}/></div> : null}
    {dashboard && area==='delivery' ? <button type="button" className="lumo-button lumo-secondary" onClick={()=>{closeTaskRuns();setArea('projects')}}>返回项目 · {dashboard.project?.name}</button> : null}
  </div>
}
