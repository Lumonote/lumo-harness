import { useEffect, useState } from 'react'
import { statusFromTaskState, taskNodeId, type RunTreeItem, type RunTreeNode, type RunTreeStatus } from '../../../../shared/seam-contracts/run-tree.ts'
import { BusyButton, ConfirmButton } from './surface-shell.tsx'
import { formatDuration } from './room-labels.ts'
import './run-history.css'

export interface RunTreeTask {
  id: string; title: string; state: string; assignee_name?: string; assignee_worker_id?: string; assignee_user_id: string
  project_id?: string; access?: string; business_state?: string; scheduler_task_id?: string; created_at: string; updated_at: string
}
type TaskAction<T> = (task: T) => Promise<void>
export interface TaskActions<T> {
  showRuns?: TaskAction<T>; cancel?: TaskAction<T>; retry?: TaskAction<T>; reassign?: TaskAction<T>; busy?: string
}
export const historyLabels: Record<RunTreeStatus, string> = {
  pending: '等待中', running: '运行中', awaiting_ask: '等待人工', succeeded: '已完成', failed: '失败', cancelled: '已取消',
}
export const emptyFilter = { project: '', query: '', status: '', model: '' }
type Filter = typeof emptyFilter

// Include ancestors for context, but never infer model or state from siblings.
function matchTree(item: RunTreeItem, filter: Filter, searchMatched: boolean): RunTreeItem | undefined {
  const { node } = item
  const matched = searchMatched || [node.title, node.id, node.agent, node.model].some(field => field?.toLowerCase().includes(filter.query))
  if (matched && (!filter.status || filter.status === node.status) && (!filter.model || node.model === filter.model)) return item
  const children = item.children.flatMap(child => matchTree(child, filter, matched) ?? [])
  return children.length ? { node, children } : undefined
}

export function historyRows<T extends RunTreeTask>(tasks: readonly T[], roots: RunTreeItem[], filter: Filter) {
  const byId = new Map(roots.map(root => [root.node.id, root]))
  const rows: Array<{ item: RunTreeItem; task?: T }> = []
  const models = new Set<string>()
  const collect = (item: RunTreeItem) => {
    if (item.node.model) models.add(item.node.model)
    item.children.forEach(collect)
  }
  for (const task of tasks) {
    const id = taskNodeId(task.id)
    const root = byId.get(id)
    if (root) collect(root)
    if (filter.project && filter.project !== task.project_id) continue
    const matches = !filter.query || [task.id, task.title, task.assignee_name, task.assignee_user_id, task.assignee_worker_id, task.project_id]
      .some(value => value?.toLowerCase().includes(filter.query))
    // Older tasks have not necessarily been synchronized yet. Page over the
    // authorized task catalog first, then hydrate only the runs for that page.
    const item = matchTree(root ?? {
      node: { id, kind: 'task', title: task.title, status: statusFromTaskState(task.state), askIds: [] }, children: [],
    }, filter, matches)
    if (item) rows.push({ item, task })
  }
  for (const root of roots) {
    if (root.node.kind !== 'subagent' || root.node.rootTaskId) continue
    collect(root)
    if (filter.project) continue
    const item = matchTree(root, filter, !filter.query)
    if (item) rows.push({ item })
  }
  return { rows, models: [...models].sort() }
}

export function HistoryFilters({ tasks, filter, models, apply }: {
  tasks: RunTreeTask[]; models: string[]; filter: Filter; apply(next: Filter): void
}) {
  const [query, setQuery] = useState('')
  const projects = [...new Set(tasks.flatMap(task => task.project_id ? [task.project_id] : []))].sort()
  return <form className="lumo-run-history" aria-label="筛选任务历史" onSubmit={event => {
    event.preventDefault()
    apply({ ...filter, query: query.trim().toLowerCase() })
  }}>
    <input type="search" aria-label="搜索任务或执行者" placeholder="任务、编号或执行者" value={query} onChange={e => setQuery(e.target.value)} />
    <button type="submit" className="lumo-button lumo-small">搜索</button>
    <select aria-label="按任务项目筛选" value={filter.project} onChange={e => apply({ ...filter, project: e.target.value })}>
      <option value="">全部项目</option>{projects.map(id => <option key={id}>{id}</option>)}
    </select>
    <select aria-label="按任务与运行状态筛选" value={filter.status} onChange={e => apply({ ...filter, status: e.target.value })}>
      <option value="">全部状态</option>{Object.entries(historyLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select>
    {models.length || filter.model ? <select aria-label="按运行模型筛选" value={filter.model} onChange={e => apply({ ...filter, model: e.target.value })}>
      <option value="">全部模型</option>{models.map(id => <option key={id}>{id}</option>)}
    </select> : null}
    <button type="button" className="lumo-button lumo-small lumo-secondary" disabled={!query && !Object.values(filter).some(Boolean)}
      onClick={() => { setQuery(''); apply(emptyFilter) }}>清除筛选</button>
  </form>
}

export function TaskControls<T extends RunTreeTask>({ task, actions, allowChanges }: { task: T; actions: TaskActions<T>; allowChanges: boolean }) {
  const { busy, showRuns, retry, reassign, cancel } = actions
  const mutable = allowChanges && (!task.access || task.access === 'contributor') && !['DONE', 'ARCHIVED', 'REJECTED', 'VERIFYING', 'IN_REVIEW', 'AWAITING_REVIEW'].includes(task.business_state ?? '')
  const recover = mutable && ['FAILED', 'CANCELLED', 'BLOCKED'].includes(task.state)
  return <div className="lumo-run-history-actions">
    {showRuns ? <BusyButton className="lumo-small" disabled={!!busy} busy={busy === 'runs-' + task.id} onClick={() => void showRuns(task)}>执行详情</BusyButton> : null}
    {mutable && ['ASSIGNED', 'QUEUED', 'RUNNING'].includes(task.state) && cancel ?
      <ConfirmButton busy={!!busy} confirmLabel="确认取消任务" onConfirm={() => cancel(task)}>取消任务</ConfirmButton> : null}
    {task.state === 'CANCELLING' ? <small>等待取消确认</small> : null}
    {recover && retry ? <ConfirmButton busy={!!busy} className="lumo-small" confirmLabel="确认重试任务" onConfirm={() => retry(task)}>重试任务</ConfirmButton> : null}
    {recover && reassign ? <ConfirmButton busy={!!busy} className="lumo-small" confirmLabel="确认改派任务" onConfirm={() => reassign(task)}>改派任务</ConfirmButton> : null}
  </div>
}

export function ExecutionTime({ start, end, running }: { start?: string | undefined; end?: string | undefined; running: boolean }) {
  const [now, tick] = useState(() => new Date().toISOString())
  const live = !!start && !end && running
  useEffect(() => {
    if (!live) return
    tick(new Date().toISOString())
    const interval = setInterval(() => tick(new Date().toISOString()), 1000)
    return () => clearInterval(interval)
  }, [live, start])
  return <span>{formatDuration(start, live ? now : end) || '未上报'}</span>
}

export function selectedBranch(items: RunTreeItem[], selected: string): RunTreeNode[] {
  for (const { node, children } of items) {
    if (node.id === selected) return [node]
    const branch = selectedBranch(children, selected)
    if (branch.length) return [node, ...branch]
  }
  return []
}
