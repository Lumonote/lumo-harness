import { useState } from 'react'
import { AddIcon, CloseIcon, TrashIcon } from './chat-icons.tsx'
import type { RemoteRequest } from './chat-remote-api.ts'
import { usePlanDefaults, withDefaults } from './plan-defaults.tsx'
import { blankNode, changedNodes, planCandidates, validatePlanSpec, type Actor, type Plan, type PlanNode, type PlanSpec } from './project-plan.ts'
import './project-work.css'

const split = (raw: string) => raw.split(/[,，]/u).map(x => x.trim()).filter(Boolean)
interface EditorProps {
  initial: PlanSpec; plan?: Plan; project: string; actor: Actor; request: RemoteRequest; submit(spec: PlanSpec, reason: string): Promise<void>; close(): void; transfer?: boolean
}

export function PlanEditor(props: EditorProps) {
  const seed = !props.plan && (props.transfer || !props.initial.title)
  const { data, error, reload } = usePlanDefaults(props, !!seed)
  if (!seed) return <Editor {...props} />
  if (data) return <Editor {...props} initial={withDefaults(props.initial, data)} defaultWorker={data.worker} />
  return <div className="pm-actions">
    {error ? <><small role="alert">{error}</small><button type="button" onClick={reload}>重新读取默认值</button></> : <small>正在读取项目默认值…</small>}
    <button type="button" onClick={props.close}>取消</button>
  </div>
}

function Editor({ initial, plan, project, actor, request, submit, close, transfer = false, defaultWorker = '' }: EditorProps & { defaultWorker?: string }) {
  const [spec, setSpec] = useState(initial), [reason, setReason] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [consent, setConsent] = useState(false)
  const patch = (value: Partial<PlanSpec>) => setSpec(old => ({ ...old, ...value }))
  const impact = plan && changedNodes(plan.spec, spec)
  const update = (id: string, value: Partial<PlanNode>) => patch({ nodes: spec.nodes.map(n => n.id === id ? { ...n, ...value } : n) })
  const remove = (id: string) => patch({ nodes: spec.nodes.filter(n => n.id !== id).map(n => ({ ...n, depends: n.depends.filter(d => d !== id) })) })
  const save = async () => {
    if (busy) return
    setError(''); setBusy(true)
    try {
      const prepared = { ...spec, nodes: spec.nodes.map(n => ({ ...n, criteria: n.criteria.map(c => c.trim()).filter(Boolean) })) }
      validatePlanSpec(prepared)
      if (plan && (!reason.trim() || new TextEncoder().encode(reason).length > 2000)) throw new Error('请填写变更原因，最多 2000 字节')
      const json = JSON.stringify(prepared)
      if (json.length > 200000 || new TextEncoder().encode(json).length > 220000) throw new Error('计划过大，请拆分为多个计划')
      await submit(prepared, reason.trim())
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
  }
  return <fieldset className="pm-editor" disabled={busy}>
    <div className="pm-line"><strong>{transfer ? '共享计划预览' : plan ? `修订 v${plan.revision}` : '新建项目计划'}</strong><button type="button" className="pm-icon" aria-label="取消编辑" title="取消编辑" onClick={close}><CloseIcon /></button></div>
    <label>计划目标<textarea rows={2} value={spec.title} onChange={e => patch({ title: e.target.value })} /></label>
    <div className="pm-fields">
      <label>目标集群<input placeholder="默认集群" value={spec.cluster} onChange={e => patch({ cluster: e.target.value.trim() })} /></label>
      <label>评审联系人<input placeholder="未指定" value={spec.reviewer} onChange={e => patch({ reviewer: e.target.value })} /></label>
      <label>最大并发<input type="number" min={1} max={16} value={spec.parallel} onChange={e => patch({ parallel: Number(e.target.value) })} /></label>
      <label>个人在办上限（0 不限）<input type="number" min={0} max={100} value={spec.person_limit ?? 0} onChange={e => patch({ person_limit: Number(e.target.value) })} /></label>
      <label>催办间隔（小时）<input type="number" min={1} max={720} value={spec.reminder_hours} onChange={e => patch({ reminder_hours: Number(e.target.value) })} /></label>
    </div>
    {spec.nodes.map((n, index) => {
      const bound = !!plan?.bindings[n.id]?.task || !!plan?.bindings[n.id]?.restricted
      return <details key={n.id} open={index === 0 || transfer || !n.title}>
        <summary>{n.id} · {n.title || '未命名任务'}{bound ? ' · 已派发' : ''}</summary>
        <fieldset disabled={bound}>
          <label>任务名称<input maxLength={240} value={n.title} onChange={e => update(n.id, { title: e.target.value })} /></label>
          <label>任务说明<textarea rows={2} value={n.instruction} onChange={e => update(n.id, { instruction: e.target.value })} /></label>
          <label>验收条款（每行一项）<textarea rows={2} value={n.criteria.join('\n')} onChange={e => update(n.id, { criteria: e.target.value.split('\n') })} /></label>
          <label>必需技能<input key={n.id} placeholder="以逗号分隔" defaultValue={n.skills.join(', ')} onChange={e => update(n.id, { skills: split(e.target.value), worker: '' })} /></label>
          {transfer && !consent ? <small>尚未授权共享 · 资源匹配未启用</small> : <Assignment key={JSON.stringify([project, n.skills, n.instruction, spec.person_limit])}
            actor={actor} limit={spec.person_limit ?? 0} request={request} project={project} node={n} select={worker => update(n.id, { worker })} />}
          {spec.nodes.length > 1 ? <div className="pm-options"><b>前置任务</b>{spec.nodes.filter(d => d.id !== n.id).map(d => <label key={d.id}><input type="checkbox" checked={n.depends.includes(d.id)} onChange={e => update(n.id, { depends: e.target.checked ? [...n.depends, d.id] : n.depends.filter(id => id !== d.id) })} />{d.id} · {d.title}</label>)}</div> : null}
          <div className="pm-fields"><label>前置条件<select value={n.policy} onChange={e => update(n.id, { policy: e.target.value as PlanNode['policy'] })}><option value="accepted">验收通过</option><option value="completed">中间计算执行结束</option></select></label>
            <label>优先级（9 最高）<input type="number" min={0} max={9} value={n.priority} onChange={e => update(n.id, { priority: Number(e.target.value) })} /></label></div>
        </fieldset>
        <div className="pm-fields"><label>里程碑<input value={n.milestone} onChange={e => update(n.id, { milestone: e.target.value })} /></label>
          <label>承诺日期<input type="date" value={n.due} onChange={e => update(n.id, { due: e.target.value })} /></label>
          <label>工期（自然日）<input type="number" min={0} max={3650} placeholder="未估算" value={n.days || ''} onChange={e => update(n.id, { days: Number(e.target.value) })} /></label>
        </div>
        {!bound && spec.nodes.length > 1 ? <button type="button" title="移除任务" aria-label={`移除 ${n.id}`} disabled={spec.nodes.some(t => t.depends.includes(n.id) && !!(plan?.bindings[t.id]?.task || plan?.bindings[t.id]?.restricted))} onClick={() => remove(n.id)}><TrashIcon />移除任务</button> : null}
      </details>
    })}
    <button type="button" disabled={spec.nodes.length >= 64} onClick={() => {
      let i = spec.nodes.length + 1
      while (spec.nodes.some(n => n.id === `T${i}`)) i++
      patch({ nodes: [...spec.nodes, { ...blankNode(`T${i}`), worker: defaultWorker ? `user:${defaultWorker}` : '' }] })
    }}><AddIcon />添加任务</button>
    {impact ? <><small>直接变动：{impact.changed.join('、') || '无'} · 影响下游：{impact.downstream.join('、') || '无'}</small><label>变更原因<input value={reason} onChange={e => setReason(e.target.value)} /></label></> : null}
    {transfer ? <label className="pm-consent"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} />确认向项目成员共享以上内容，并锁定本地流程。聊天、附件和仓库配置不随计划发送。</label> : null}
    {error ? <p role="alert">{error}</p> : null}
    <div className="pm-actions"><button type="button" className="pm-primary" disabled={busy || (transfer && !consent)} onClick={() => void save()}>{busy ? '保存中…' : transfer ? '确认转入项目' : plan ? '提交变更审批' : '创建计划'}</button><button type="button" onClick={close}>取消</button></div>
  </fieldset>
}

function Assignment({ request, project, actor, limit, node, select }: {
  request: RemoteRequest; project: string; actor: Actor; limit: number; node: PlanNode; select(worker: string): void
}) {
  const [candidates, setCandidates] = useState<Awaited<ReturnType<typeof planCandidates>>>()
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const load = async () => {
    setBusy(true); setError(''); setCandidates(undefined)
    try {
      setCandidates(await planCandidates(request, project, actor, node, limit))
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
  }
  const chosen = candidates?.find(c => c.worker_id === node.worker)
  return <>
    <div className="pm-actions">
      <label>负责人<select value={node.worker} onChange={e => select(e.target.value)}>
        <option value="">按能力与负载自动分派</option>
        {node.worker && !chosen ? <option value={node.worker}>{node.worker}</option> : null}
        {candidates?.map(c => <option key={c.worker_id} value={c.worker_id} disabled={!c.eligible}>
          {c.display_name} · {c.eligible ? `在办 ${c.active_tasks}` : c.reason}
        </option>)}
      </select></label>
      <button type="button" disabled={busy || !node.instruction.trim()} onClick={() => void load()}>{busy ? '匹配中…' : '匹配资源'}</button>
    </div>
    {candidates && node.worker && !chosen?.eligible ? <small role="status">{chosen?.reason || '指定执行者不在项目资源中'}</small> : null}
    {candidates && !candidates.some(c => c.eligible) ? <small>暂无符合条件的执行者</small> : null}
    {error ? <small role="alert">{error}</small> : null}
  </>
}
