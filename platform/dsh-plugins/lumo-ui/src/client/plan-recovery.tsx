import { useEffect, useRef, useState } from 'react'
import { ApiError } from './api.ts'
import { CheckIcon, MembersIcon, NextIcon, RefreshIcon } from './chat-icons.tsx'
import { executionID, taskPath, type ExecutionRun, type ExecutionSnapshot, type ExecutionTask, type RemoteRequest } from './chat-remote-api.ts'
import { recommendWorkers, waitingCounts } from './plan-advice.ts'
import { money, planURL, runLabel, type Actor, type Plan, type PlanRow } from './project-plan.ts'

type Action = 'retry' | 'reassign'
interface Candidate { worker_id: string; display_name: string; active_tasks: number }
interface RecoveryContext { request: RemoteRequest; actor: Actor; plan: Plan; row: PlanRow; editable: boolean }
interface Props extends RecoveryContext {
  snapshot: ExecutionSnapshot
  busy: boolean
  setBusy(value: boolean): void
  finish(message: string, failed: boolean): void
}

function failedBranch(row: PlanRow) {
  return !row.restricted && !!row.b.task && !row.review && !['DONE','REJECTED','ARCHIVED'].includes(row.b.business ?? '')
    && ['FAILED','BLOCKED','CANCELLED'].includes(row.b.state ?? '')
}

// Follow only unresolved edges. An accepted, already dispatched or hidden branch
// cannot be counted as waiting on an operator's recovery decision.
export function recoveryQueue(rows: PlanRow[]) {
  const visible = rows.filter(r => !r.restricted && !r.done)
  const count = waitingCounts(visible)
  const groups = ['待恢复', '待评审', '派单受阻', '等待调度', '等待前置'] as const
  return groups.map(group => ({ group, items: visible.filter(r => {
    if (failedBranch(r)) return group === '待恢复'
    if (r.review) return group === '待评审'
    if (r.b.task && r.b.state === 'QUEUED' && !r.b.node) return group === '等待调度'
    if (r.waiting.length) return group === '等待前置'
    return group === '派单受阻' && !!r.b.issue
  }).map(row => ({ row, downstream: count(row.n.id) }))
    .sort((a,b) => b.downstream - a.downstream || b.row.n.priority - a.row.n.priority) }))
}

export function RecoveryList({ rows, inspect }: { rows: PlanRow[]; inspect(id: string): void }) {
  const groups = recoveryQueue(rows)
  return <section className="pm-recovery-list" aria-label="任务恢复清单">
    {rows.some(r => r.restricted) ? <small>仅统计可见任务及其可见依赖</small> : null}
    {!groups.some(g => g.items.length) ? <small role="status">当前没有可见的恢复或等待项</small> : null}
    {groups.map(({ group, items }) => items.length ? <section key={group}>
      <strong>{group} · {items.length}</strong>
      {items.map(({ row: r, downstream }) => <button className="pm-entry" key={r.n.id} type="button" data-tone={failedBranch(r) || r.b.scheduling === 'deferred' ? 'risk' : ''} onClick={() => inspect(r.n.id)}>
        <span><b>{r.n.id} · {r.n.title}</b><small>{[r.who, r.b.node, r.b.attempt && `第 ${r.b.attempt} 次运行`, r.b.avoid_node && `本次避开节点 ${r.b.avoid_node}`].filter(Boolean).join(' · ')}</small></span>
        <span><b>{r.state}</b><small>{[downstream ? `${downstream} 项下游等待` : '', r.n.due && `承诺 ${r.n.due}`].filter(Boolean).join(' · ')}</small></span><NextIcon />
      </button>)}
    </section> : null)}
  </section>
}

export function matchingRun({ row: { b }, snapshot: { run, runs, task }, actor, plan }: Pick<Props, 'row' | 'snapshot' | 'actor' | 'plan'>) {
  return run && run.id === runs[0]?.id && run.id === b.run && run.attempt === b.attempt && run.realm === actor.realm && task.realm === actor.realm
    && task.id === b.task && run.task_id === task.id && task.project_id === plan.project && task.scheduler_task_id === run.id && run.scheduler_task_id === run.id
    && task.state === b.state && run.state === b.state && (task.business_state ?? '') === (b.business ?? '')
    && (!b.failure_kind || !run.failure_kind || run.failure_kind === b.failure_kind)
    && executionID(b.worker) && task.assignee_worker_id === b.worker && run.worker_id === b.worker
    && (task.assigned_node_id ?? '') === (b.node ?? '') && (run.assigned_node_id ?? '') === (b.node ?? '')
}

async function replacements({ request, plan, actor, row: { b } }: RecoveryContext, signal: AbortSignal) {
  const data = await request<{ realm: string; user: string; project: string; id: string; revision: number; task_id: string; run_id: string; candidates: Candidate[] }>(planURL(plan.project), {
    method: 'POST', signal, body: JSON.stringify({ action: 'recovery_preview', expected_realm: actor.realm, expected_user: actor.userId,
      id: plan.id, expected: plan.revision, task_id: b.task, run_id: b.run }),
  })
  if (data.realm !== actor.realm || data.user !== actor.userId || data.project !== plan.project || data.id !== plan.id || data.revision !== plan.revision
    || data.task_id !== b.task || data.run_id !== b.run || !Array.isArray(data.candidates) || !data.candidates.every(c => c && executionID(c.worker_id)
      && c.worker_id !== b.worker && typeof c.display_name === 'string' && Number.isSafeInteger(c.active_tasks) && c.active_tasks >= 0)
    || new Set(data.candidates.map(c => c.worker_id)).size !== data.candidates.length) throw Error('候选名单与当前运行不符')
  return data.candidates
}

async function recover({ request, actor, plan, row: { b } }: Props, action: Action, reason: string, target: string, avoid: boolean, signal: AbortSignal) {
  const expected = { realm: actor.realm, user: actor.userId, project: plan.project, plan: plan.id, revision: plan.revision,
    run: b.run, attempt: b.attempt, worker: b.worker, state: b.state, node: b.node ?? '', avoid_node: avoid }
  const { task, run } = await request<{ task: ExecutionTask; run: ExecutionRun }>(`${taskPath(b.task!)}/${action}`, {
    method: 'POST', signal, body: JSON.stringify({ expected, reason: reason.trim(), ...(action === 'reassign' ? { assignee_worker_id: target } : {}) }),
  })
  const worker = action === 'reassign' ? target : b.worker
  if (task?.id !== b.task || task?.project_id !== plan.project || task.realm !== actor.realm || task.assignee_worker_id !== worker ||
    !executionID(run?.id) || run.id === b.run || task.scheduler_task_id !== run.id || run.scheduler_task_id !== run.id || run.task_id !== b.task ||
    run.realm !== actor.realm || run.attempt !== b.attempt! + 1 || run.worker_id !== worker || run.state !== 'QUEUED') throw Error('恢复回执不匹配')
  return `已创建第 ${run.attempt} 次运行 · ${worker} · ${run.id}`
}

function recoveryError(error: unknown) {
  if (error instanceof ApiError) {
    if ([401,403,404].includes(error.status)) return '账号或任务权限已变化，请重新打开项目。'
    if (error.status === 409) {
      switch ((error.body as { error?: unknown } | null)?.error) {
        case 'recovery_owner_review': return '本次运行失败后需要恢复审批，请项目负责人在「巡检与报告」中立即巡检，核对并批准本次恢复。'
        case 'recovery_effects_unresolved': return '请先在可信交付记录中确认旧任务已停止，并核对外部操作的影响。确认前无法重试或改派。'
        case 'recovery_capacity': return '计划或执行者已达并发上限，待有空余名额后再恢复。'
        case 'recovery_budget': return '项目已达预算上限，请联系项目负责人核对预算。'
        case 'recovery_member': return '执行者已不可用，请核对项目成员或重新匹配接手人。'
        default: return '运行、计划或派单条件已变化，请核对最新证据。'
      }
    }
    if (error.status === 422) return '接手人已不符合任务要求，请重新匹配。'
    if (error.status === 400) return '恢复请求未通过校验，请核对原因和运行记录。'
  }
  return '未能确认恢复结果，请核对最新运行和审计记录。未自动重发。'
}

export function PlanRecovery(props: Props) {
  const { snapshot: { run, runs, task }, row, editable, busy, setBusy, finish } = props
  const [action, setAction] = useState<Action>(), [reason, setReason] = useState(''), [target, setTarget] = useState(''), [avoid, setAvoid] = useState(false)
  const [choices, setChoices] = useState<Candidate[]>(), [error, setError] = useState('')
  const pending = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => pending.current?.abort(), [])
  if (!failedBranch(row) || (run && run.id !== runs[0]?.id)) return null
  if (!editable || task.access === 'viewer') return <small>只读 · 恢复需要项目编辑和任务协作权限</small>
  if (!run || !matchingRun(props) || task.access !== 'contributor') return <small role="status">计划与当前运行尚未核对一致，暂不可恢复。</small>
  const load = async () => {
    pending.current?.abort()
    const controller = new AbortController(); pending.current = controller
    setTarget(''); setChoices(undefined); setError('')
    try {
      const next = await replacements(props, controller.signal)
      if (!controller.signal.aborted) setChoices(next)
    } catch (e) {
      if (controller.signal.aborted) return
      if (e instanceof ApiError && [401,403,404,409].includes(e.status)) finish(recoveryError(e), true)
      else setError('无法核对接手人，请重新匹配。')
    } finally { if (pending.current === controller) pending.current = undefined }
  }
  const ranked = choices && recommendWorkers(props.plan, row.n, choices)
  const advisor = target ? ranked?.find(c => c.worker_id === target) : ranked?.[0]
  const valid = reason.trim() !== '' && reason.length <= 500 && (action === 'retry' || choices?.some(c => c.worker_id === target))
  const submit = async () => {
    if (!action || busy || pending.current || !valid) return
    const controller = new AbortController(); pending.current = controller
    setBusy(true)
    try {
      const message = await recover(props, action, reason, target, avoid, controller.signal)
      if (!controller.signal.aborted) finish(message, false)
    } catch (e) { if (!controller.signal.aborted) finish(recoveryError(e), true) }
    finally { if (pending.current === controller) pending.current = undefined }
  }
  if (!action) return <div className="pm-actions pm-recovery-actions">
    <button type="button" onClick={() => setAction('retry')}><RefreshIcon />重试当前任务</button>
    <button type="button" onClick={() => { setAction('reassign'); void load() }}><MembersIcon />改派其他执行者</button>
  </div>
  return <fieldset className="pm-editor pm-recovery" aria-label="恢复当前任务" disabled={busy}>
    <div className="pm-line"><strong>{action === 'retry' ? '原执行者重试' : '改派任务'}</strong><small>第 {run.attempt} 次 · {runLabel(run.state)} → 第 {run.attempt + 1} 次</small></div>
    <small>{run.worker_id} · {run.assigned_node_id || '未分配节点'} · 仅恢复当前分支，保留历史和承诺日期</small>
    {action === 'reassign' ? <>
      <div className="pm-actions"><label>接手人<select aria-label="接手人" value={target} disabled={!choices?.length} onChange={e => setTarget(e.target.value)}>
        <option value="">{error ? '匹配失败' : !choices ? '正在匹配…' : choices.length ? '选择接手人' : '暂无符合条件的接手人'}</option>
        {ranked?.map((c,i) => <option key={c.worker_id} value={c.worker_id}>{!i ? '推荐 · ' : ''}{c.display_name} · 在办 {c.active_tasks}{target !== c.worker_id ? ` · ${c.worker_id}` : ''}</option>)}
      </select></label><button type="button" className="pm-icon" title="重新匹配" aria-label="重新匹配" disabled={!choices && !error} onClick={() => void load()}><RefreshIcon /></button></div>
      {advisor ? <small>{target ? '当前选择' : '首选'} · {advisor.worker_id} · 已通过资源匹配 · 在办 {advisor.active_tasks} 项
        {advisor.total ? ` · 同技能已验收 ${advisor.completed}/${advisor.total}${advisor.mean !== undefined ? ' · 平均 ' + money(advisor.mean) : ''}` : ' · 暂无同技能记录'}</small> : null}
      {ranked && ranked.length > 1 ? <small>优先考虑当前在办较少者，同等负载参考本计划同技能任务的验收率和可比成本。</small> : null}
      {target ? <small role="status">执行者将从 {run.worker_id} 改为 {target}</small> : null}
      {error ? <small role="alert">{error}</small> : null}
    </> : null}
    <label>恢复原因<textarea rows={2} maxLength={500} value={reason} placeholder="例如：原节点离线，已确认上次执行停止" onChange={e => setReason(e.target.value)} /></label>
    {run.assigned_node_id ? <label className="pm-consent"><input type="checkbox" checked={avoid} onChange={e => setAvoid(e.target.checked)} />本次避开节点 {run.assigned_node_id}</label> : null}
    {avoid ? <small>若没有其他符合条件的节点，新运行将等待调度。</small> : null}
    <div className="pm-actions pm-recovery-actions">
      <button type="button" onClick={() => { pending.current?.abort(); pending.current = undefined; setAction(undefined); setAvoid(false); setReason('') }}>取消</button>
      <button type="button" className="pm-primary" disabled={!valid || busy} onClick={() => void submit()}><CheckIcon />{busy ? '提交中…' : action === 'retry' ? '确认重试' : '确认改派'}</button>
    </div>
  </fieldset>
}
