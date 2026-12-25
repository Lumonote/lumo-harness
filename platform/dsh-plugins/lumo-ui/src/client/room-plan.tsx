import { useEffect, useMemo, useState } from 'react'
import type { RoomView } from '../../../acp-engines/src/role-room-model.ts'
import type { ProjectWorkflow, PlanHandoff } from '../../../acp-engines/src/project-workflow-model.ts'
import { api } from './api.ts'
import { connectedRequest, useConnectedContext } from './connected-context.ts'
import { changePlan, preflightPlan, workflowPlan, type PlanSpec } from './project-plan.ts'
import { loadExecutionOptions, type ExecutionProject } from './chat-remote-api.ts'
import { ProjectWork } from './project-work.tsx'
import { PlanEditor } from './plan-editor.tsx'
import { ChatButton } from './chat-button.tsx'

type Action = (body: Record<string, unknown>) => Promise<boolean>
interface Props { room: RoomView; run: ProjectWorkflow; action?: Action; disabled?: boolean; memory?: boolean; trajectory?: boolean }
export function RoomPlan(props: Props) {
  const ctx = useConnectedContext()
  const request = useMemo(() => ctx.id ? connectedRequest(ctx.id) : api, [ctx.id])
  const actor = ctx.id ? ctx.connection?.account : props.room
  const target = props.run.handoff
  if (!actor || (target && (target.connection !== ctx.id || target.realm !== actor.realm || target.user !== actor.userId))) return <small role="status">请切回移交计划时的服务器与账号</small>
  const scope = { realm: actor.realm, user: actor.userId, connection: ctx.id }
  return <RoomPlanTarget key={JSON.stringify([scope, props.room.id, props.run.id])} {...props} scope={scope} request={request} />
}

function RoomPlanTarget({ room, run, action, disabled, memory, trajectory, request, scope }: Props & { request: typeof api; scope: Omit<PlanHandoff, 'plan' | 'payload' | 'project'> }) {
  const [expanded, setExpanded] = useState(false), [project, setProject] = useState(''), [pending, setPending] = useState(false)
  const [projects, setProjects] = useState<ExecutionProject[]>(), [error, setError] = useState(''), [search, setSearch] = useState(''), [offset, setOffset] = useState(0), [more, setMore] = useState(false)
  const target = run.handoff
  const actor = { realm: scope.realm, userId: scope.user }
  useEffect(() => {
    if (!expanded || target) return
    setProjects(undefined); setError('')
    const controller = new AbortController()
    const timer = window.setTimeout(() => void loadExecutionOptions(request, { kind: 'room', id: room.id, realm: scope.realm, userId: scope.user }, controller.signal, { query: search, offset }).then(page => {
      if (controller.signal.aborted) return
      setProjects(page.projects.filter(p => ['owner', 'editor'].includes(p.yourRole))); setMore(page.hasMore)
    }).catch(e => { if (!controller.signal.aborted) setError(String(e)) }), 150)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [expanded, target, scope.realm, scope.user, request, room.id, offset, search])
  const transfer = async (spec?: PlanSpec) => {
    if (!action || pending) return
    setPending(true); setError('')
    try {
      const next = target ?? { ...scope, project, payload: JSON.stringify(spec) }
      // Lock the source before the first network write. A lost acknowledgement
      // is replayed with the same snapshot and source, never a fresh task.
      if (!target) {
        if (!spec) throw new Error('移交内容缺失')
        await preflightPlan(request, next.project, actor, room.id, run.id, spec)
        if (!await action({ action: 'handoff', runId: run.id, expected: run.updatedAt, handoff: next })) throw new Error('本地计划未锁定，请刷新后重试')
      }
      const plan = await changePlan(request, next.project, actor, { action: 'create', room: room.id, source: run.id, spec: JSON.parse(next.payload!) })
      if (!await action({ action: 'handoff', runId: run.id, handoff: { ...scope, project: next.project, plan } })) throw new Error('未保存移交回执，请重新核对')
    } catch (e) { setError(String(e)) } finally { setPending(false) }
  }
  if (target?.plan) return <ProjectWork request={request} actor={actor} project={target.project} room={room.id} initialId={target.plan} memory={!!memory} trajectory={!!trajectory} />
  if (target) return <div className="pm-work"><small>计划已锁定 · {target.project} · 等待服务器回执</small>{error ? <p role="alert">{error}</p> : null}{action ? <button type="button" disabled={pending || disabled} onClick={() => void transfer()}>核对并重试移交</button> : null}</div>
  return <div className="pm-work"><ChatButton type="button" disabled={disabled || pending} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起移交' : '转为项目计划'}</ChatButton>
    {expanded ? <><input type="search" aria-label="搜索目标项目" placeholder="搜索项目" value={search} onChange={e => { setProject(''); setOffset(0); setSearch(e.target.value) }} />
      <label>目标项目<select value={project} disabled={pending} onChange={e => setProject(e.target.value)}><option value="">{projects ? projects.length ? '请选择项目' : '没有可编辑的项目' : '正在加载…'}</option>{projects?.map(p => <option key={p.id} value={p.id}>{p.name} · {p.id}</option>)}</select></label>
      {more || offset ? <div className="pm-actions"><button type="button" disabled={!offset} onClick={() => { setOffset(offset - 100); setProject('') }}>上一页</button><button type="button" disabled={!more} onClick={() => { setOffset(offset + 100); setProject('') }}>下一页</button></div> : null}
      {error ? <p role="alert">{error}</p> : null}
      {project ? <PlanEditor key={project} project={project} actor={actor} transfer request={request} initial={workflowPlan(run)} close={() => setProject('')} submit={transfer} /> : null}</> : null}
  </div>
}

function LinkedPlan({ room, run, memory = false }: Props) {
  const [expanded, setExpanded] = useState(false)
  return <details className="pm-portfolio" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>{memory ? '项目上下文' : '跨节点轨迹'} · {run.goal}</summary>
    {expanded ? <RoomPlan room={room} run={run} memory={memory} trajectory={!memory} /> : null}
  </details>
}

export function LinkedRoomPlans({ room, memory = false }: { room: RoomView; memory?: boolean }) {
  return <>{room.workflows?.filter(run => run.handoff).map(run => <LinkedPlan key={run.id} room={room} run={run} memory={memory} />)}</>
}
