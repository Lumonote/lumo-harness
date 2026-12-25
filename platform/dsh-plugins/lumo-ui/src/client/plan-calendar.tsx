import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Activity } from './plan-activity.ts'
import { capacitySchedule, durationHistory, recommendWorkers, waitingCounts } from './plan-advice.ts'
import { addDays, money, planCandidates, type Actor, type Plan, type PlanRow, type PlanSpec } from './project-plan.ts'
import type { RemoteRequest } from './chat-remote-api.ts'
import { CheckIcon, DownIcon, NextIcon } from './chat-icons.tsx'
import './plan-calendar.css'

interface Common { rows: PlanRow[]; inspect(id: string): void }
interface Props extends Common {
  plan: Plan; activity: Activity | undefined; baseline: PlanSpec | undefined
  actor: Actor | undefined; request: RemoteRequest; revise: ((spec: PlanSpec) => void) | undefined
}

const icons = {
  expand: 'M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5',
  shrink: 'M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5',
  gantt: 'M4 4v16h16M8 7h5M11 12h8M8 16h4',
  path: 'M4 5h5v5H4zM15 14h5v5h-5zM9 7.5h5a3 3 0 0 1 3 3V14',
  team: 'M3 20v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2M12.5 7.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0M16 4a3.6 3.6 0 0 1 0 7M21 20v-2a4 4 0 0 0-3-4',
  adjust: 'M4 7h4m4 0h8M4 17h9m4 0h3M8 5h4v4H8zM13 15h4v4h-4z',
  flag: 'M5 21V4h14l-3 5 3 5H5',
  info: 'M12 8h.01M11 12h1v4h1M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
}
function Glyph({ name }: { name: keyof typeof icons }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={icons[name]} /></svg>
}

// Use a modal in the top layer. The workbench may live inside a transformed,
// clipped desktop pane where fixed positioning cannot escape its ancestors.
export function Expandable({ title, children, tools }: { title: string; children: ReactNode; tools?: ReactNode }) {
  const [wide, setWide] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null), opener = useRef<HTMLButtonElement>(null), restore = useRef(false)
  useEffect(() => {
    const node = dialog.current
    if (!wide || !node) {
      if (restore.current) opener.current?.focus()
      return
    }
    restore.current = true
    if (node.showModal) node.showModal()
    else node.open = true
    return () => node.close?.()
  }, [wide])
  const heading = <div className="pm-view-heading">
    <strong>{title}</strong>{tools}
    <button ref={wide ? undefined : opener} type="button" onClick={() => setWide(!wide)}>
      <Glyph name={wide ? 'shrink' : 'expand'} />{wide ? '退出全屏' : '全屏查看'}
    </button>
  </div>
  return wide ? <dialog className="pm-wide" ref={dialog} onCancel={() => setWide(false)} aria-label={title}>
    <div className="pm-work">{heading}{children}</div>
  </dialog> : <>{heading}{children}</>
}

const signed = (n: number) => n > 0 ? `+${n}` : String(n)

export function PlanCalendar(props: Props) {
  const { rows, plan, inspect, baseline, revise, activity } = props
  const [view, setView] = useState<'甘特图'|'依赖图'|'资源'>('甘特图')
  const [parallel, setParallel] = useState(plan.spec.parallel), [delay, setDelay] = useState(''), [extra, setExtra] = useState(1)
  const visible = rows.filter(r => !r.restricted)
  const pending = visible.filter(r => !r.done)
  const target = pending.find(r => r.n.id === delay)
  const changed = !!target || parallel !== plan.spec.parallel
  const history = durationHistory(rows,activity)
  const today = new Date()
  const calculate = (limit: number, slip = '') => capacitySchedule(rows, plan.spec.person_limit ?? 0, { parallel:limit, slip, extra }, today, history)
  const current = calculate(plan.spec.parallel)
  const output = changed ? calculate(parallel, target?.n.id) : current
  const spare = !changed && parallel < 16 && output?.late.length ? calculate(parallel + 1) : undefined
  const counts = waitingCounts(visible)
  const milestones = [...new Set(visible.map(r => r.n.milestone || '未分组'))]
  const affected = output && current ? visible.filter(r => output.slots.get(r.n.id)?.end !== current.slots.get(r.n.id)?.end) : []
  const forecast = (r: PlanRow) => output?.slots.get(r.n.id)
  const late = visible.filter(r => forecast(r)?.late)
  const reset = () => { setParallel(plan.spec.parallel); setDelay(''); setExtra(1) }
  const tools = <div className="pm-calendar-views" role="group" aria-label="排期视图">
    {(['甘特图','依赖图','资源'] as const).map(name =>
      <button type="button" aria-pressed={view === name} key={name} onClick={() => setView(name)}>
        <Glyph name={name === '资源' ? 'team' : name === '甘特图' ? 'gantt' : 'path'} />{name}
      </button>)}
  </div>
  return <Expandable title="交付排期" tools={tools}>
    <div className="pm-planner">
      <div className="pm-pathline">
        <span><Glyph name="path" />剩余关键路径 <b>{output ? output.path.join(' → ') || '已验收' : '缺少工期或权限'}</b></span>
        {output && output.days > 0 ? <>
          <span>{output.days} 天</span>
          <span>{changed ? '试算' : '预计'}完成 <b>{addDays(today, output.days - 1)}</b></span>
          <span data-late={!!late.length}>{late.length} 项预计延期</span>
        </> : null}
      </div>
      {visible.length !== rows.length ? <small>含受限任务，仅展示可见项，暂停全局工期推演。</small> : null}
      {view === '依赖图' ? <DependencyGraph rows={visible} inspect={inspect} critical={output?.path ?? []} /> : null}
      {view === '资源' ? <ResourceList {...props} rows={visible} /> : null}
      {view === '甘特图' ? <>
        {milestones.map(name => <Timeline key={name} name={name} rows={visible.filter(r => (r.n.milestone || '未分组') === name)}
          today={today} output={output} baseline={baseline} inspect={inspect} />)}
        {pending.some(r => !r.n.days) ? <small>工期缺失时会参考同技能任务的中位耗时。至少需要 2 次已验收的完整运行，可在轨迹中加载更早动态。</small> : null}
        <div className="pm-schedule-tools">
          {pending.length && output && current ? <>
            <details className="pm-scenario"><summary><Glyph name="adjust" />模拟排期{changed ? ' · 已调整' : ''}<DownIcon /></summary>
              <div className="pm-fields">
                <label>模拟并发<select value={parallel} onChange={e => setParallel(+e.target.value)}>{Array.from({length:16},(_,i)=><option key={i} value={i+1}>{i+1}</option>)}</select></label>
                <label>延期任务<select value={target?.n.id ?? ''} onChange={e => setDelay(e.target.value)}><option value="">无变更</option>{pending.map(({n}) => <option key={n.id} value={n.id}>{n.id} · {n.title}</option>)}</select></label>
                <label>增加工期（天）<input type="number" disabled={!target} min={1} max={365} value={extra} onChange={e => setExtra(Math.min(365,Math.max(1,Math.trunc(+e.target.value))))} /></label>
              </div>
              <small>已派任务保持原位，试算不会提交变更。</small>
              <button type="button" disabled={!changed} onClick={reset}>恢复当前方案</button>
            </details>
            {changed ? <div className="pm-review" role="status">
              <b>模拟结果 · 总工期 {signed(output.days - current.days)} 天 · 延期任务 {current.late.length} → {output.late.length} 项</b>
              {affected.map(r => <small key={r.n.id}>{r.n.id} · {r.n.title} · {current.slots.get(r.n.id)!.forecast} → {forecast(r)!.forecast}</small>)}
              <small>图表显示模拟方案</small>
            </div> : null}
            {spare && spare.days < current.days ? <small>并发增至 {parallel + 1} 时总工期可缩短 {current.days - spare.days} 天，预计延期 {spare.late.length} 项。请先核对节点余量及预算。</small> : null}
            {!changed && late.length ? <details>
              <summary><Glyph name="flag" />改期建议 · {late.length} 项<DownIcon /></summary>
              {late.map(r => <p key={r.n.id}>{r.n.title} · {r.who} · {r.n.due} → {forecast(r)!.forecast} · 延期 {forecast(r)!.late} 天 · {forecast(r)!.reason || r.state} · {counts(r.n.id)} 项下游等待</p>)}
              {revise ? <button className="pm-primary" type="button" onClick={() => revise({ ...plan.spec, nodes: rows.map(r => forecast(r)?.late ? { ...r.n, due:forecast(r)!.forecast } : r.n) })}>预填改期申请</button> : null}
            </details> : null}
          </> : null}
          <details>
            <summary><Glyph name="info" />估算依据<DownIcon /></summary>
            <small>按 UTC 自然日，从今天起按完整工期推演未验收任务。考虑前置条件、优先级、计划并发和已指定人员的在办上限。假定阻塞及时解除，未计外部排队及额外评审时间。</small>
          </details>
        </div>
      </> : null}
    </div>
  </Expandable>
}

type TimelineProps = Common & Pick<Props, 'baseline'> & {
  name: string; today: Date; output: ReturnType<typeof capacitySchedule>
}

function Timeline({ name, rows, today, output, baseline, inspect }: TimelineProps) {
  const costs = rows.flatMap(r => r.b.cost === undefined ? [] : [r.b.cost])
  const days = output?.days || 0
  // Tick positions use actual UTC day offsets, including a shorter final interval.
  const step = Math.max(1, Math.ceil(days / 7))
  const ticks = Array.from({length:Math.ceil(days / step)}, (_,i) => addDays(today, i * step))
  const scale = `${100 * step / (days || 1)}%`
  return <section className="pm-calendar">
    <div className="pm-milestone">
      <strong><Glyph name="flag" />{name}</strong>
      <span>{rows.filter(r => r.done).length}/{rows.length} 已验收</span>
      {costs.length ? <span>{money(costs.reduce((sum,c) => sum+c, 0))}</span> : null}
    </div>
    {days > 0 ? <div className="pm-ruler">
      <span>任务与承诺日期</span>
      <div>{ticks.map((date, i) => <span key={date}
        style={{ width:`${100 * Math.min(step,days-i*step) / days}%` }}>
        <time dateTime={date} title={date}>{date.slice(5).replace('-', '/')}</time>
      </span>)}</div>
      <span>预计起止 · UTC</span>
    </div> : null}
    {rows.map(r => {
      const original = baseline?.nodes.find(n => n.id === r.n.id)?.due, slot = output?.slots.get(r.n.id)
      const range = slot && !r.done ? `${addDays(today,slot.start)} 至 ${slot.forecast}` : ''
      return <button className="pm-gantt" type="button" key={r.n.id} data-late={!!slot?.late}
        data-done={r.done} data-critical={output?.path.includes(r.n.id)} onClick={() => inspect(r.n.id)}>
        <span className="pm-gantt-title">
          <strong>{r.n.id} · {r.n.title}</strong>
          <small>承诺 {r.n.due || '未设置'}{original && original !== r.n.due ? ` · 基线 ${original}` : ''}</small>
        </span>
        <b className="pm-lane" style={days ? {backgroundSize:scale} : undefined}>
          {slot && days && !r.done ? <span className="pm-duration" title={range}
            style={{left:`${100*slot.start/days}%`,width:`${100*(slot.end-slot.start)/days}%`}}>
            <strong>{slot.end-slot.start} 天</strong>
          </span> : null}
        </b>
        <small className="pm-result">
          {r.done ? <strong><CheckIcon />已验收</strong> : slot ? <>
            <strong>{slot.late ? `预计延期 ${slot.late} 天` : slot.reason || r.state}</strong>
            <time title={range} aria-label={range}>{addDays(today,slot.start).slice(5).replace('-', '/')} 至 {slot.forecast.slice(5).replace('-', '/')}</time>
            {slot.late && slot.reason ? <small>{slot.reason}</small> : null}
            {slot.samples ? <small>参考 {slot.samples} 个样本</small> : null}
          </> : '待估算'}
        </small>
      </button>
    })}
  </section>
}

function DependencyGraph({rows, inspect, critical}:Common & { critical:string[] }) {
  const [focus, setFocus] = useState('')
  const byId = new Map(rows.map(r => [r.n.id, r]))
  const counts = waitingCounts(rows)
  const selected = byId.get(focus) ?? rows.find(r => r.n.id === critical[0]) ?? rows.find(r => !r.done) ?? rows[0]
  if (!selected) return <small>暂无可见任务</small>
  const upstream = rows.filter(r => selected.n.depends.includes(r.n.id))
  const downstream = rows.filter(r => r.n.depends.includes(selected.n.id))
  const branch = (group: PlanRow[], title: string) => <section>
    <strong>{title} · {group.length}</strong>
    <div>{group.map(r =>
      <button type="button" key={r.n.id} data-done={r.done} data-critical={critical.includes(r.n.id)} onClick={() => setFocus(r.n.id)}>
        <b>{r.n.id} · {r.n.title}</b>
        <small>{r.done ? <CheckIcon /> : null}{r.state}</small>
      </button>)}
      {!group.length ? <small>无可见任务</small> : null}
    </div>
  </section>
  return <>
    <div className="pm-dependency-focus">
      <label>聚焦任务<select value={selected.n.id} onChange={e => setFocus(e.target.value)}>
        {rows.map(({n}) => <option key={n.id} value={n.id}>{n.id} · {n.title}</option>)}
      </select></label>
      <small>选择相邻任务，查看它的前置和下游。</small>
    </div>
    <div className="pm-dependencies">
      {branch(upstream, '直接前置')}
      <section className="pm-selected">
        <strong>当前任务</strong>
        <button type="button" data-before={!!upstream.length} data-after={!!downstream.length} onClick={() => inspect(selected.n.id)}>
          <b>{selected.n.id} · {selected.n.title}</b>
          <small>{selected.state} · {counts(selected.n.id)} 项下游等待</small>
          {selected.n.depends.length ? <small>{selected.n.policy === 'accepted' ? '前置验收后放行' : '前置执行结束后放行'}</small> : null}
          <span>查看任务<NextIcon /></span>
        </button>
      </section>
      {branch(downstream,'直接下游')}
    </div>
  </>
}

function ResourceList({ rows, inspect, plan, actor, request, revise }: Props) {
  const groups = new Map<string, PlanRow[]>()
  for (const r of rows) {
    if (r.done || r.review) continue
    const worker = r.b.worker || r.n.worker
    const group = groups.get(worker) ?? []
    group.push(r)
    groups.set(worker,group)
  }
  const reserved = (r: PlanRow) => ['ASSIGNED','RUNNING','QUEUED','CANCELLING'].includes(r.b.state ?? '')
  const used = rows.filter(r => !r.done && !r.review && reserved(r)).length
  const undispatched = rows.filter(r => !r.done && !r.b.task).length
  return <>
    <div className="pm-resource-summary">
      <strong>计划并发 <b>{used} / {plan.spec.parallel}</b></strong>
      <span aria-hidden="true">{Array.from({length:plan.spec.parallel}, (_,i) => <i key={i} data-used={i < used} />)}</span>
      <strong>待派单 <b>{undispatched}</b></strong>
    </div>
    <small>仅统计本计划可见的在办和待派任务。推荐前会核对当前权限、技能和可用容量。</small>
    {!groups.size ? <small>当前没有执行资源需求</small> : null}
    {[...groups].map(([id,tasks]) => {
      const count = tasks.filter(reserved).length
      const limit = id.startsWith('user:') ? plan.spec.person_limit : 0
      return <section className="pm-workers" key={id}>
        <div className="pm-milestone">
          <strong><Glyph name="team" />{id || '自动匹配'}</strong>
          {limit ? <meter aria-label="个人在办" min={0} value={count} max={limit} /> : null}
          <span>{count} 项在办{limit ? ` · 上限 ${limit}` : ''}</span>
          <span>{tasks.length} 项任务</span>
        </div>
        {tasks.map(r => <div key={r.n.id} className="pm-resource">
          <button type="button" className="pm-resource-task" onClick={() => inspect(r.n.id)}>
            <strong>{r.n.id} · {r.n.title}</strong>
            <small>{r.state}{r.n.days ? ` · ${r.n.days} 天` : ''}{r.n.due ? ` · 承诺 ${r.n.due}` : ''}</small>
            <NextIcon />
          </button>
          {!r.b.task && actor && revise ? <Matching key={plan.revision} row={r} plan={plan} revise={revise} actor={actor} request={request} /> : null}
          {r.b.task && !r.review && ['BLOCKED','FAILED','CANCELLED'].includes(r.b.state ?? '') ? <small>打开任务核对当前运行和恢复条件，再考虑重试或改派。</small> : null}
        </div>)}
      </section>
    })}
  </>
}

function Matching({row,plan,actor,request,revise}:Pick<Props,'plan'|'request'> & {row:PlanRow; actor:Actor; revise(spec:PlanSpec):void}) {
  const [choices, setChoices] = useState<Awaited<ReturnType<typeof planCandidates>>>()
  const [busy, setBusy] = useState(false), [error,setError] = useState(false)
  const match = async () => {
    setBusy(true); setError(false); setChoices(undefined)
    try { setChoices(await planCandidates(request, plan.project, actor, row.n, plan.spec.person_limit ?? 0)) }
    catch { setError(true) }
    finally { setBusy(false) }
  }
  const recommended = choices && recommendWorkers(plan, row.n, choices)[0]
  return <>
    <button type="button" disabled={busy} onClick={() => void match()}>{busy ? '匹配中…' : '推荐执行者'}</button>
    {error ? <small role="alert">匹配失败，请刷新核对项目权限。</small> : null}
    {choices && !recommended ? <small>暂无符合条件的执行者</small> : null}
    {recommended ? <div className="pm-match">
      <div><strong>推荐 {recommended.display_name}</strong>
        <small>在办 {recommended.active_tasks} 项 · {recommended.total ? `同技能已验收 ${recommended.completed}/${recommended.total}` : '暂无同技能记录'}
        {recommended.mean !== undefined ? ` · 平均 ${money(recommended.mean)}` : ''}</small></div>
      {row.n.worker === recommended.worker_id ? <small>已指定该执行者</small> : <button className="pm-primary" type="button" onClick={() => revise({
        ...plan.spec, nodes: plan.spec.nodes.map(n => n.id === row.n.id ? {...n, worker:recommended.worker_id} : n),
      })}>预填负责人申请</button>}
    </div> : null}
  </>
}
