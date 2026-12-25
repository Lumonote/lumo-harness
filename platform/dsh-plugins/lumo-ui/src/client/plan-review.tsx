import { useEffect, useRef, useState } from 'react'
import type { RoomView } from '../../../acp-engines/src/role-room-model.ts'
import { acpCall, scopeKey, type SessionIdentity } from './acp-session-state.ts'
import { openAgentRoom } from './agent-navigation.ts'
import { selectedConnection } from './connected-context.ts'
import { changedNodes, type Actor, type Plan, type PlanPage } from './project-plan.ts'

export function SourceRoom({ plan, actor }: { plan: Plan; actor: Actor }) {
  const [error, setError] = useState('')
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [plan.room, plan.id, actor.userId, actor.realm])
  async function navigate() {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    setError('')
    try {
      const { room, identity } = await acpCall<{ room: RoomView; identity: SessionIdentity }>(
        `/lumo/api/acp/rooms/${encodeURIComponent(plan.room)}`, { signal: controller.signal, cache: 'no-store' })
      if (controller.signal.aborted) return
      const target = room.workflows?.find(run => run.id === plan.source)?.handoff
      if (identity.realm !== actor.realm || identity.userId !== actor.userId || room.realm !== identity.realm || room.userId !== identity.userId || room.projectId !== identity.projectId
        || plan.room !== room.id || target?.project !== plan.project || target.plan !== plan.id
        || target.user !== actor.userId || target.realm !== actor.realm || target.connection !== '' || selectedConnection()) {
        throw new Error('source mismatch')
      }
      openAgentRoom(room.id, scopeKey(identity))
    } catch {
      if (!controller.signal.aborted) setError('当前设备或账号无法确认来源群组')
    }
  }
  return <><button type="button" onClick={() => void navigate()}>返回来源群组</button>{error ? <small role="alert">{error}</small> : null}</>
}

interface ReviewProps {
  plan: Plan; page: PlanPage; busy: boolean
  decide(action: 'approve' | 'reject' | 'withdraw', reason?: string): void
}

export function PlanReview({ plan, page, busy, decide }: ReviewProps) {
  const [reason, setReason] = useState('')
  const pending = plan.pending
  if (!pending) return null
  const impact = changedNodes(plan.spec, pending.spec)
  const { spec } = pending
  return <section className="pm-review" aria-label="计划变更审批">
    <strong>待项目负责人审批 · {pending.author}</strong>
    <p>{pending.reason}</p>
    <small>当前承诺仍生效 · 影响下游：{impact.downstream.join('、') || '无'}</small>
    <details>
      <summary>查看变更 · {impact.changed.length} 项任务</summary>
      <b>{spec.title}</b>
      <small>集群 {spec.cluster || '默认'} · 并发 {spec.parallel} · 个人上限 {spec.person_limit || '不限'} · 评审 {spec.reviewer || '未指定'} · 催办 {spec.reminder_hours} 小时</small>
      {impact.changed.map(id => {
        const before = plan.spec.nodes.find(n => n.id === id)
        const after = spec.nodes.find(n => n.id === id)
        return <article key={id}>
          <b>{id} · {after?.title ?? before?.title}</b>
          <small>{before ? `${before.worker || '自动分派'} · ${before.due || '未排期'}` : '新增'} → {after ? `${after.worker || '自动分派'} · ${after.due || '未排期'}` : '删除'}</small>
          {after ? <><p>{after.instruction}</p><small>验收：{after.criteria.join('；')}</small>
            <small>前置 {after.depends.join('、') || '无'} · {after.policy === 'accepted' ? '验收通过' : '执行结束'} · 工期 {after.days || '待估算'} · {after.milestone || '未分组'}</small>
            <small>技能 {after.skills.join('、') || '不限'} · 优先级 {after.priority}</small></> : null}
        </article>
      })}
    </details>
    <div className="pm-actions">
      {page.role === 'owner' ? <>
        <button type="button" className="pm-primary" disabled={busy} onClick={() => decide('approve')}>批准变更</button>
        <input aria-label="退回原因" placeholder="退回原因" value={reason} onChange={e => setReason(e.target.value)} />
        <button type="button" disabled={busy || !reason.trim()} onClick={() => decide('reject', reason.trim())}>退回</button>
      </> : null}
      {page.user === pending.author && page.role !== 'viewer' ? <button type="button" disabled={busy} onClick={() => decide('withdraw')}>撤回申请</button> : null}
    </div>
  </section>
}
