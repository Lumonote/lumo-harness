/**
 * 运行树面板（P0-3）：任务 → 运行 → 子 Agent，替换旧的“任务执行投影”（OrchestrationTopology）。
 *
 * 数据流：
 *   1. 取最近任务及其 runs（治理面现有接口），把 task/run 及 run.session_ref 登记到 /lumo/api/run-tree/links；
 *   2. 取 /lumo/api/asks 的待处理 Ask，按 source.run_id / session_ref 登记到 /lumo/api/run-tree/asks；
 *   3. 拉快照 /lumo/api/run-tree，再订阅 /lumo/api/run-tree/events 增量（seq 跳号就重拉快照）。
 * 回退开关：localStorage `lumo.runTree = 'legacy'`（或 URL `?runTree=legacy`）恢复旧拼接视图。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { buildRunTree, emptyRunTree, runNodeId, statusFromTaskState, taskNodeId, type RunTreeDelta, type RunTreeItem, type RunTreeNode, type RunTreeState, type RunTreeStatus } from '../../../../shared/seam-contracts/run-tree.ts'
import type { Ask } from '../../../../shared/seam-contracts/asks.ts'
import { effectiveStatus } from '../../../../shared/seam-contracts/asks.ts'
import { api } from './api.ts'
import { DiffReviewPanel } from './diff-review-panel.tsx'
import { useListWindow } from './list-window.tsx'
import { emptyFilter, ExecutionTime, HistoryFilters, historyLabels, historyRows, selectedBranch, TaskControls, type RunTreeTask, type TaskActions } from './run-history.tsx'
export type { RunTreeTask } from './run-history.tsx'
import { RunTreeStream } from './run-tree-stream.ts'
import { onRuntimeStatus, runtimeStatus, type RuntimeStatus } from './runtime-status.ts'
import { HANDOFF_DIAGNOSTICS, RunTreeHandoffs } from './run-tree-handoffs.tsx'
import { BusyButton, Empty, Notice } from './surface-shell.tsx'
import './run-tree-panel.css'

export const RUN_TREE_FLAG = 'lumo.runTree'

/** 默认启用新运行树；显式设成 legacy 才回退旧视图。 */
export function runTreeEnabled(): boolean {
  try {
    if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('runTree') === 'legacy') return false
    if (typeof localStorage !== 'undefined' && localStorage.getItem(RUN_TREE_FLAG) === 'legacy') return false
  } catch { /* 隐私模式等读不到存储时用默认值 */ }
  return true
}

interface TaskRunLite { id: string; attempt: number; worker_id: string; session_ref?: string; state: string; started_at?: string; ended_at?: string; created_at: string; last_error?: string }

export const RUN_TREE_STATUS_LABEL = historyLabels
/** 状态色走 CSS 变量，主题缺省时给出可读的回退色 */
export const RUN_TREE_STATUS_COLOR: Record<RunTreeStatus, string> = {
  pending: 'var(--lumo-muted)', running: 'var(--lumo-cyan)', awaiting_ask: 'var(--lumo-warn)',
  succeeded: 'var(--lumo-mint)', failed: 'var(--lumo-danger)', cancelled: 'var(--lumo-muted)',
}
const KIND_LABEL: Record<RunTreeNode['kind'], string> = { task: '任务', run: '运行', subagent: '子 Agent' }

export function RunTreePanel<T extends RunTreeTask>({ tasks, limit = 8, ...actions }: { tasks: T[]; limit?: number } & TaskActions<T>) {
  const [tree, setTree] = useState<RunTreeState>(emptyRunTree)
  const [asks, setAsks] = useState<Ask[]>([])
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [selected, setSelected] = useState<string>('')
  const [loading, setLoading] = useState(false)
  const [notice, setNotice] = useState('')
  const streamRef = useRef<RunTreeStream | null>(null)
  const syncGeneration = useRef(0)
  const [filter, setFilter] = useState(emptyFilter)
  const [review, setReview] = useState('')
  const [partial, setPartial] = useState(false)
  const { rows, models } = useMemo(() => historyRows(tasks, buildRunTree(Object.values(tree.nodes)), filter), [tasks, tree, filter])
  const page = useListWindow(rows.length, '任务历史', { size: limit, scope: JSON.stringify(filter) })
  const displayed = rows.slice(page.start, page.end)
  const forest = displayed.map(row => row.item)
  // Avoid re-posting links on every SSE update. Only a changed page or
  // freshly read task catalog requires synchronization with the control plane.
  const pageIDs = JSON.stringify(displayed.flatMap(row => row.task ? [row.task.id] : []))
  const visible = useMemo(() => {
    const ids = new Set<string>(JSON.parse(pageIDs))
    return tasks.filter(task => ids.has(task.id))
  }, [tasks, pageIDs])
  const select = (id: string) => { setSelected(id); setReview('') }
  useEffect(() => { setSelected(''); setReview('') }, [page.start, filter])

  const loadSnapshot = useCallback(() => streamRef.current?.refresh() ?? Promise.resolve(), [])
  useEffect(() => {
    let source: EventSource | undefined
    const close = () => {
      source?.close()
      source = undefined
      streamRef.current?.dispose()
      streamRef.current = null
      syncGeneration.current++
    }
    const connect = (status?: RuntimeStatus) => {
      if (status === 'offline' || status === 'exited') {
        close()
        setLoading(false)
        setNotice(status === 'offline' ? '本机运行时暂时不可用，运行树已暂停更新。' : '本机运行时已退出，请重启桌面应用。')
        return
      }
      if (!streamRef.current) {
        const stream = new RunTreeStream(signal => api('/lumo/api/run-tree', { signal }), setTree, setNotice)
        streamRef.current = stream
        source = typeof EventSource === 'undefined' ? undefined : new EventSource('/lumo/api/run-tree/events')
        source?.addEventListener('hello', () => stream.hello())
        source?.addEventListener('delta', message => {
          try { stream.delta(JSON.parse((message as MessageEvent<string>).data) as RunTreeDelta) }
          catch { void stream.refresh() }
        })
        if (source) source.onerror = () => stream.disconnected()
      }
      // On wake read the authoritative snapshot, never replay link/Ask writes.
      if (status === 'ready') void streamRef.current.refresh()
    }
    connect(runtimeStatus())
    const unsubscribe = onRuntimeStatus(connect)
    return () => { unsubscribe(); close() }
  }, [])

  const sync = useCallback(async () => {
    if (!streamRef.current) return
    const generation = ++syncGeneration.current
    const current = () => generation === syncGeneration.current
    setLoading(true); setNotice(''); setPartial(false)
    try {
      const links: Array<Record<string, unknown>> = []
      const runsByTask = await Promise.all(visible.map(task => api<{ runs?: TaskRunLite[] }>(`/lumo/api/tasks/${encodeURIComponent(task.id)}/runs`).then(r => r.runs ?? []).catch(() => undefined)))
      if (!current()) return
      setPartial(runsByTask.some(runs => !runs))
      visible.forEach((task, index) => {
        links.push({ id: taskNodeId(task.id), kind: 'task', title: task.title, status: statusFromTaskState(task.state), agent: task.assignee_name ?? task.assignee_worker_id ?? task.assignee_user_id, startedAt: task.created_at })
        for (const run of runsByTask[index] ?? []) {
          links.push({
            id: runNodeId(run.id), kind: 'run', parentId: taskNodeId(task.id), title: `第 ${run.attempt} 次运行`, status: statusFromTaskState(run.state), agent: run.worker_id,
            ...(run.session_ref ? { sessionId: run.session_ref } : {}), ...(run.started_at ? { startedAt: run.started_at } : {}), ...(run.ended_at ? { endedAt: run.ended_at } : {}), ...(run.last_error ? { detail: run.last_error } : {}),
          })
        }
      })
      for (let start = 0; start < links.length && current(); start += 200) {
        await api('/lumo/api/run-tree/links', { method: 'POST', body: JSON.stringify({ nodes: links.slice(start, start + 200) }) })
      }
      if (!current()) return
      const askList = await api<{ asks: Ask[] }>('/lumo/api/asks').then(r => r.asks ?? []).catch(() => [] as Ask[])
      if (!current()) return
      setAsks(askList)
      for (const ask of askList) {
        if (!current()) return
        if (!ask.source.run_id && !ask.source.session_ref) continue
        const state = effectiveStatus(ask) === 'pending' ? 'pending' : 'resolved'
        await api('/lumo/api/run-tree/asks', { method: 'POST', body: JSON.stringify({ askId: ask.id, state, runId: ask.source.run_id, sessionRef: ask.source.session_ref }) }).catch(() => undefined)
      }
      if (current()) await loadSnapshot()
    } catch (reason) { if (current()) setNotice(reason instanceof Error ? reason.message : String(reason)) } finally { if (current()) setLoading(false) }
  }, [visible, loadSnapshot])

  useEffect(() => { void sync(); return () => { syncGeneration.current++ } }, [sync])

  const branch = selected ? selectedBranch(forest, selected) : []
  const node = branch.at(-1)
  const parent = branch.at(-2)
  const nodeAsks = node ? asks.filter(ask => node.askIds.includes(ask.id) || (ask.source.session_ref && tree.sessions[ask.source.session_ref] === node.id)) : []
  const task = visible.find(t => taskNodeId(t.id) === branch[0]?.id)
  const filtering = Object.values(filter).some(Boolean)
  const reviewKey = node?.sessionId && JSON.stringify([node.id, node.sessionId])

  return <div className="lumo-run-tree" data-run-tree="v1">
    <header><div><span className="lumo-inspector-label">任务 → 运行 → 子 Agent</span><b>运行树</b><small>子 Agent 来自 dsh 生命周期事件；等待人工的节点会关联到待处理 Ask。</small></div><BusyButton busy={loading} className="lumo-small" onClick={() => void sync()}>刷新</BusyButton></header>
    {tasks.length || rows.length || filtering ? <>
      <HistoryFilters tasks={tasks} filter={filter} models={models} apply={setFilter} />
      <p className="lumo-run-history-summary">{rows.length} 条任务或独立协作记录 · 运行和子 Agent 按已上报信息筛选，保留所属任务。</p>
      {page.controls}
    </> : null}
    {partial ? <p className="lumo-run-history-summary" role="status">部分任务运行记录读取失败，可能显示上次同步结果。请刷新重试。</p> : null}
    {notice ? <Notice error close={() => setNotice('')}>{notice}</Notice> : null}
    {forest.length ? <ul role="tree" className="lumo-run-tree-list">{forest.map(item => <RunTreeRow key={item.node.id} item={item} depth={0} collapsed={collapsed} toggle={id => setCollapsed(c => ({ ...c, [id]: !c[id] }))} selected={selected} select={select} />)}</ul> : <Empty>{filtering ? '没有匹配的任务或运行记录。' : '还没有可展示的任务；创建委派后会出现任务、运行和子 Agent。'}</Empty>}
    {node ? <aside className="lumo-run-tree-detail" aria-label="节点详情">
      <b>{KIND_LABEL[node.kind]} · {node.title}</b>
      <small>{node.id}</small>
      <dl>
        <dt>状态</dt><dd style={{ color: RUN_TREE_STATUS_COLOR[node.status] }}>{RUN_TREE_STATUS_LABEL[node.status]}</dd>
        {parent ? <><dt>上级</dt><dd><button type="button" className="lumo-run-parent" onClick={() => select(parent.id)}>{parent.title}</button></dd></> : null}
        {task?.project_id ? <><dt>项目</dt><dd>{task.project_id}</dd></> : null}
        {node.agent ? <><dt>执行者</dt><dd>{node.agent}</dd></> : null}
        {node.model ? <><dt>模型</dt><dd>{node.model}</dd></> : null}
        {node.startedAt ? <><dt>{node.kind === 'task' ? '创建' : '开始'}</dt><dd>{node.startedAt}</dd></> : null}
        {node.kind !== 'task' ? <><dt>耗时</dt><dd><ExecutionTime start={node.startedAt} end={node.endedAt} running={node.status === 'running' || node.status === 'awaiting_ask'} /></dd></> : null}
        {node.endedAt ? <><dt>结束</dt><dd>{node.endedAt}</dd></> : null}
        {node.detail ? <><dt>说明</dt><dd>{node.detail}</dd></> : null}
      </dl>
      {node.handoffs?.length ? <RunTreeHandoffs steps={node.handoffs} /> : null}
      {nodeAsks.length ? <div><span className="lumo-inspector-label">待处理 Ask</span>{nodeAsks.map(ask => <p key={ask.id} data-ask-id={ask.id}><b>{ask.title}</b> <small>{effectiveStatus(ask)} · 到“待处理审批与提问”中处理</small></p>)}</div> : null}
      {node.sessionId && reviewKey ? <BusyButton className="lumo-small" aria-expanded={review === reviewKey}
        onClick={() => setReview(review === reviewKey ? '' : reviewKey)}>{review === reviewKey ? '收起文件变更' : '查看工具与文件变更'}</BusyButton> : null}
      {task ? <TaskControls key={JSON.stringify([node.id, task.id, task.scheduler_task_id, task.state, task.business_state])} task={task} actions={actions} allowChanges={node.kind === 'task'} /> : null}
    </aside> : null}
    {reviewKey && review === reviewKey && node?.sessionId ? <DiffReviewPanel key={reviewKey} request={api} initialSession={node.sessionId} /> : null}
  </div>
}

function RunTreeRow({ item, depth, collapsed, toggle, selected, select }: { item: RunTreeItem; depth: number; collapsed: Record<string, boolean>; toggle: (id: string) => void; selected: string; select: (id: string) => void }) {
  const { node, children } = item
  const latest = node.handoffs?.at(-1)
  const open = !collapsed[node.id]
  return <li role="treeitem" aria-expanded={children.length ? open : undefined} aria-selected={selected === node.id} data-node-kind={node.kind} data-status={node.status}>
    <div className="lumo-run-tree-row" style={{ paddingLeft: depth * 16 }}>
      {children.length ? <button type="button" className="lumo-run-tree-toggle" aria-label={open ? '折叠' : '展开'} onClick={() => toggle(node.id)}>{open ? '▾' : '▸'}</button> : <span className="lumo-run-tree-toggle" aria-hidden="true">·</span>}
      <button type="button" className="lumo-run-tree-node" onClick={() => select(node.id)}>
        <i aria-hidden="true" style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 4, background: RUN_TREE_STATUS_COLOR[node.status], marginRight: 6 }} />
        <small>{KIND_LABEL[node.kind]}</small> <b>{node.title}</b> <small>{node.agent ?? ''} · {RUN_TREE_STATUS_LABEL[node.status]}{latest ? ` · 交接 ${node.handoffs?.length} 次 · ${HANDOFF_DIAGNOSTICS[latest.phase].label}` : ''}{node.askIds.length ? ` · ${node.askIds.length} 个 Ask` : ''}</small>
      </button>
    </div>
    {children.length && open ? <ul role="group">{children.map(child => <RunTreeRow key={child.node.id} item={child} depth={depth + 1} collapsed={collapsed} toggle={toggle} selected={selected} select={select} />)}</ul> : null}
  </li>
}
