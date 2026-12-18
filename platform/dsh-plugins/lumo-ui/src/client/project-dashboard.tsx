import { useRef, useState } from 'react'
import { api } from './api.ts'
import { MagneticButton, BusyButton } from './surface-shell.tsx'
import type { Row } from './surface-types.ts'
import { ProjectMembersPanel, type ProjectMember } from './cluster-panels.tsx'
import { ProjectWork } from './project-work.tsx'
import { ProjectDeliveries } from './project-deliveries.tsx'
import { PlanDefaultsPanel } from './plan-defaults.tsx'
import { ManagerSettingsPanel } from './project-manager.tsx'
import { money, type Actor as ProjectActor } from './project-plan.ts'
import { ProjectSettingsPanel } from './project-settings-panel.tsx'
import { ProjectBudgetPanel } from './project-budget-panel.tsx'
import { ProjectSpacesPanel, ProjectAutomationsPanel, ProjectArtifactsPanel, type ProjectResourceSpace, type ProjectResourceArtifact } from './project-resources-panel.tsx'

interface Automation { automationId: string; projectId: string; triggerKind: string; triggerSpec: string; flowRef: string; enabled: boolean; revision: number }
export interface Dashboard {
  project?: Row; yourRole?: string; members?: unknown[]; artifacts?: unknown[]; spaces?: unknown[]; automations?: Automation[]
  usage?: Array<{costUsd?: number}>; budget?: { amount?: number; remaining?: number; state?: string }
}

export function DashboardSheet({ data, clusterReady, close, refresh, lifecycle, request = api, workActor, onOpenTask, analyze, target }: { data: Dashboard; clusterReady: boolean; close: () => void; refresh: () => Promise<void>; lifecycle: (action: 'archive' | 'unarchive') => Promise<void>; request?: typeof api; workActor?: ProjectActor | null; onOpenTask?: (id:string)=>void; analyze?: ((prompt:string)=>void) | undefined; target?: { plan: string; node: string } | undefined }) {
  const project = data.project ?? {}
  const [view, setView] = useState<'work' | 'deliveries' | 'settings'>('work')
  const [delivery, setDelivery] = useState<{ plan: string; node: string }>()
  const selection = delivery ?? target
  const showWork=!!workActor && clusterReady && project.status==='active' && !!project.id && workActor.realm===project.realm
  const projectID = project.id ?? ''
  const owner = data.yourRole === 'owner'
  const canEdit = clusterReady && project.status === 'active' && (owner || data.yourRole === 'editor')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const pending = useRef(false)
  const costs = data.usage?.map(item => item.costUsd)
  const spent = costs?.length && costs.every(v => typeof v === 'number' && Number.isFinite(v)) ? costs.reduce<number>((sum, v) => sum + v!, 0) : undefined
  const budgetState = data.budget?.state
  const warning = budgetState === 'hard' ? '已达预算硬上限' : budgetState === 'soft' ? '剩余额度低于软限额' : budgetState === 'within' && (data.budget?.remaining ?? 0) < 0 ? '正在使用透支额度' : ''
  const facts = [['成员', data.members?.length ?? 0], ['知识空间', data.spaces?.length ?? 0], ['制品', data.artifacts?.length ?? 0], ['自动化', data.automations?.length ?? 0], ['累计费用', money(spent)], ['剩余 tokens', budgetState === 'unknown' ? '未设置' : data.budget?.remaining ?? data.budget?.amount ?? '未设置']]
  const [budgetOpen, setBudgetOpen] = useState(false)
  const perform = async (key: string, operation: () => Promise<unknown>) => {
    if (pending.current) return
    pending.current = true; setBusy(key); setError('')
    try { await operation() } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { pending.current = false; setBusy('') }
  }
  return <>
  <div className="pm-sheet-backdrop" aria-hidden="true" />
  <aside className="lumo-sheet" aria-label="项目详情">
    <header><div><span className="lumo-eyebrow">项目详情卡</span><h3>{project.name ?? project.id}</h3><p>{data.yourRole ?? '成员'} · {project.realm ?? '未设置'} · {project.status === 'active' ? '启用中' : project.status ?? '未声明状态'}</p></div><div className="lumo-sheet-actions"><BusyButton busy={busy === 'refresh'} disabled={busy !== ''} className="lumo-secondary lumo-small" onClick={() => void perform('refresh', refresh)}>刷新</BusyButton>{owner && clusterReady ? <BusyButton busy={busy === 'lifecycle'} disabled={busy !== ''} className="lumo-danger lumo-small" onClick={() => void perform('lifecycle', () => lifecycle(project.status === 'archived' ? 'unarchive' : 'archive'))}>{project.status === 'archived' ? '恢复项目' : '归档项目'}</BusyButton> : null}<MagneticButton aria-label="关闭项目详情" className="lumo-quiet" onClick={close}>×</MagneticButton></div></header>
    <div className="lumo-fact-grid">{facts.map(([label, value]) => <div key={String(label)}><small>{label}</small><b>{String(value)}</b></div>)}</div>
    {warning ? <div role="status" className="lumo-cluster-feedback">{warning} · {project.name ?? project.id}</div> : null}
    {error ? <div className="lumo-cluster-feedback error" role="alert">{error}</div> : null}
    {showWork ? <div className="pm-tabs">
      <button type="button" aria-pressed={view === 'work'} onClick={() => { setView('work'); setDelivery(undefined) }}>项目工作</button>
      <button type="button" aria-pressed={view === 'deliveries'} onClick={() => setView('deliveries')}>项目成果</button>
      <button type="button" aria-pressed={view === 'settings'} onClick={() => setView('settings')}>项目配置</button>
    </div> : null}
    {showWork && view === 'deliveries' ? <ProjectDeliveries key={JSON.stringify([workActor.realm, workActor.userId, projectID])} request={request} project={projectID} actor={workActor}
      open={(plan, node) => { setDelivery({ plan, node }); setView('work') }} />
    : showWork && view === 'work' ? <ProjectWork request={request} project={projectID} actor={workActor} open={onOpenTask} analyze={analyze} {...(selection ? { initialId: selection.plan, initialNode: selection.node } : {})} memory/> : <>
    {clusterReady && projectID ? <ProjectSettingsPanel key={projectID} request={request} project={{ id: projectID, name: project.name ?? '', status: project.status ?? '' }} role={data.yourRole ?? ''} refresh={refresh} /> : null}
    {showWork ? <PlanDefaultsPanel actor={workActor} project={projectID} request={request} members={(data.members ?? []) as ProjectMember[]} editable={owner}/> : null}
    {showWork ? <ManagerSettingsPanel key={JSON.stringify([workActor.realm, workActor.userId, projectID, owner])} actor={workActor} project={projectID} request={request} editable={owner}/> : null}
    {clusterReady && projectID ? <details className="lumo-budget-details" onToggle={event => setBudgetOpen(event.currentTarget.open)}>
      <summary>项目预算<span>查看额度与管理本期预算</span></summary>
      {budgetOpen ? <ProjectBudgetPanel key={projectID} request={request} projectID={projectID} editable={owner && project.status === 'active'} /> : null}
    </details> : null}
    {clusterReady ? <ProjectMembersPanel request={request} projectID={projectID} members={(data.members ?? []) as ProjectMember[]} editable={owner} refresh={refresh} /> : null}
    <ProjectSpacesPanel key={`spaces:${projectID}`} request={request} projectID={projectID} spaces={(data.spaces ?? []) as ProjectResourceSpace[]} editable={canEdit} refresh={refresh} canManageGrants={owner && clusterReady} members={(data.members ?? []) as ProjectMember[]} />
    <ProjectAutomationsPanel key={`automations:${projectID}`} request={request} projectID={projectID} automations={data.automations ?? []} editable={canEdit} refresh={refresh} />
    <ProjectArtifactsPanel key={`artifacts:${projectID}`} request={request} projectID={projectID} artifacts={(data.artifacts ?? []) as ProjectResourceArtifact[]} editable={canEdit} refresh={refresh} />
    </>}
  </aside>
  </>
}
