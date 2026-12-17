import { DownIcon, NextIcon } from './chat-icons.tsx'
import { deliveryLabel, runLabel, type PlanPage, type PlanRow } from './project-plan.ts'
import type { PlanEvent } from './plan-activity.ts'

interface Props {
  rows: PlanRow[]; history: PlanPage['history']; inspect(id: string, run?: string): void; versions(): void
  activity: PlanPage['activity']; loading: boolean; older(): void
  filter: string; setFilter(value: string): void
}

const labels: Record<string, string> = {
  run_created: '创建运行', retry_requested: '重新派单', reassigned: '改派执行者', execution_result: '执行回执',
  scheduler_failed: '调度器已回收任务',
  device_execution_dispatched: '已下发节点', device_execution_accepted: '节点已接单', device_execution_rejected: '节点拒绝',
  device_execution_cancel_requested: '请求停止', delivery_prepared: '准备交付', delivery_submitted: '已提交交付',
  delivery_reviewed: '独立审核记录', delivery_interrupted: '交付中断', artifact_withdrawn: '撤回产物',
  route: '路由', assign: '派单', start: '开始执行', verify: '发起核验', submit_review: '提交评审',
  complete: '验收结果', reject: '驳回', archive: '归档', reroute: '重新分派',
}

function eventLabel(e: PlanEvent) {
  if (e.kind === 'progress_updated') {
    const status = e.state === 'blocked' ? '进度阻塞' : e.state === 'at_risk' ? '进度有风险' : '进度更新'
    return e.percent === undefined ? status : `${status} · ${e.percent}%`
  }
  const state = e.state && (['execution_result', 'scheduler_failed'].includes(e.kind) ? runLabel(e.state) : deliveryLabel(e.state))
  return [labels[e.kind] ?? '任务动态', state].filter(Boolean).join(' · ')
}

function category(e: PlanEvent) {
  if (e.kind === 'revision') return '计划变更'
  if (e.kind === 'progress_updated') return '进度'
  return /^(delivery_|artifact_|submit_review|verify|complete|reject|archive)/u.test(e.kind) ? '交付与评审' : '派单与运行'
}

export function PlanTrajectory({ rows, history, inspect, versions, activity, loading, older, filter, setFilter }: Props) {
  const byTask = new Map(rows.filter(r => !r.restricted && r.b.task).map(r => [r.b.task!, r]))
  const events = activity ? activity.events.flatMap((e, i) => {
    if (filter !== '全部动态' && category(e) !== filter) return []
    const row = e.task ? byTask.get(e.task) : undefined
    if (!row && e.kind !== 'revision') return []
    return [{ key: e.key, at: e.at, fresh: i < activity.added,
      title: row ? `${row.n.id} · ${row.n.title}` : `v${e.revision} · ${e.reason}`,
      detail: [e.attempt ? `第 ${e.attempt} 次运行` : '', e.actor, e.node].filter(Boolean).join(' · '),
      status: row ? eventLabel(e) : '计划变更', open: row ? () => inspect(row.n.id, e.run) : versions }]
  }) : [
    ...(history ?? []).map(h => ({
      key: `rev:${h.revision}`, at: h.at, fresh: false, title: `v${h.revision} · ${h.reason}`,
      detail: h.author, status: '计划变更', open: versions,
    })),
    ...rows.flatMap(({ b, n, state, restricted }) => !restricted && b.task && b.updated ? [{
      key: `task:${b.task}`, at: b.updated, fresh: false, title: `${n.id} · ${n.title}`,
      detail: [b.attempt ? `第 ${b.attempt} 次运行` : '', b.worker, b.node].filter(Boolean).join(' · '),
      status: state, open: () => inspect(n.id),
    }] : []),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  return <section aria-label="项目轨迹时间线" className="pm-trajectory">
    <div className="pm-line"><small role="status">{activity ? activity.mode === 'reset' ? '已重新同步最近动态' : activity.added ? `新增 ${activity.added} 条动态` : `已加载 ${activity.events.length} 条动态` : loading ? '正在同步轨迹…' : '最近状态 · 服务器未提供事件历史'}{rows.some(r => r.restricted) ? ' · 部分执行记录受限' : ''}</small>
      {activity ? <select aria-label="筛选轨迹类型" value={filter} onChange={e => setFilter(e.target.value)}>
        {['全部动态', '派单与运行', '进度', '交付与评审', '计划变更'].map(name => <option key={name}>{name}</option>)}
      </select> : null}</div>
    {!events.length && !loading ? <small>{filter === '全部动态' ? '暂无可见动态' : '已加载记录中没有匹配项'}</small> : null}
    {events.map(item => <button type="button" className="pm-entry" data-fresh={item.fresh} key={item.key} onClick={item.open}>
      <span><b>{item.title}</b><small>{item.detail}</small></span>
      <span><b>{item.status}</b><small><time dateTime={item.at}>{new Date(item.at).toLocaleString()}</time></small></span>
      <NextIcon />
    </button>)}
    {activity?.older ? <button type="button" disabled={loading} onClick={older}><DownIcon />加载更早动态</button> : null}
  </section>
}
