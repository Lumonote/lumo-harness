import { localizedTaskState } from './task-labels.ts'
import { BusyButton, Empty } from './surface-shell.tsx'
import type { TaskIntentContract, TaskScoreBreakdown } from './cluster-panels.tsx'
import { downloadFile } from './download-file.ts'

export interface DelegatedTask { id: string; title: string; intent: string; project_id?: string; requester_user_id: string; assignee_user_id: string; assignee_worker_id?: string; worker_id?: string; worker_kind?: 'human' | 'agent'; assignee_name?: string; business_state?: string; confidence_band?: 'AUTO' | 'SUGGESTED' | 'MANUAL'; state: string; match_score: number; selected_skills: string[]; scheduler_task_id?: string; assigned_node_id?: string; last_error?: string; created_at: string; updated_at: string
  // 治理面的任务读面本来就返回这些列；之前只是没在这里声明，于是运维面
  // 看得见任务却看不见它当初承诺了什么。全部可选：老数据行可能没有契约。
  required_tags?: string[]; required_skills?: string[]; inferred_tags?: string[]; inferred_skills?: string[]; rationale?: string[]
  intent_contract?: TaskIntentContract; score_breakdown?: TaskScoreBreakdown; score_weights?: Record<string, number>; schedule?: unknown
}

// Cancellation must remain visible while the business state is still ASSIGNED.
export function localizedTaskDisplayState(task: DelegatedTask): string {
  return localizedTaskState(task.state === 'CANCELLING' ? task.state : task.business_state ?? task.state)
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

export function OrchestrationTopology({ tasks, busy, cancel, retry, reassign, showRuns }: {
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
