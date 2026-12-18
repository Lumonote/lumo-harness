import { useId, useMemo, useState } from 'react'
import { addDays } from './project-plan.ts'
import type { PortfolioSummary } from './project-portfolio.tsx'
import { AddIcon, DownIcon, NextIcon, TrashIcon } from './chat-icons.tsx'
import './plan-calendar.css'
import './project-portfolio.css'

type Job = PortfolioSummary['assignments'][number]
type Jobs = ReadonlyMap<string, Job>
type Edge = readonly [string, string]
interface Props {
  rows: PortfolioSummary[]
  open(project: string, plan: string, node: string): void
}

export function dependencyJobs(rows: PortfolioSummary[]): Map<string, Job> {
  const jobs = new Map<string, Job>()
  for (const row of rows) if (!row.unavailable) for (const t of row.assignments) {
    if (t.project !== row.id) continue
    jobs.set(JSON.stringify([t.project,t.plan,t.node]),t)
  }
  return jobs
}

interface Window { start: number; end: number }
interface Effect {
  job: Job
  base: Window | undefined
  preview: Window | undefined
  delta: number | undefined
  dueRisk: boolean
}

// This is an ephemeral scenario on visible assignments only. The graph is
// independent of dispatch: no edges, dates or task contents leave this view.
export function dependencyImpact(jobs: Jobs, edges: Edge[], delay: string, days: number, now: Date) {
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw Error('请输入 0 至 3650 的整数天数。')
  const children = new Map<string,Set<string>>(), parents = new Map<string,string[]>()
  for (const [from,to] of edges) {
    const a = jobs.get(from), b = jobs.get(to)
    if (!a || !b) throw Error('任务可见范围已变化，请重新选择。')
    if (a.project === b.project) throw Error('请选择不同项目的任务。')
    if (children.get(from)?.has(to)) throw Error('已经添加过这条依赖。')
    if (!children.has(from)) children.set(from,new Set())
    children.get(from)!.add(to)
    if (!parents.has(from)) parents.set(from,[])
    if (!parents.has(to)) parents.set(to,[])
    parents.get(to)!.push(from)
  }
  if (delay && !parents.has(delay)) throw Error('请重新选择延期任务。')
  const counts = new Map([...parents].map(([id, deps]) => [id, deps.length]))
  const order = [...counts].filter(([,degree]) => !degree).map(([id]) => id)
  const effects = new Map<string, Effect>(), affected = new Set<string>()
  for (const id of order) {
    const job = jobs.get(id)!
    const calculate = (key:'base'|'preview') => {
      if (!job.days) return
      let start = 0
      for (const before of parents.get(id)!) {
        const prior = effects.get(before)?.[key]
        if (!prior) return
        start = Math.max(start,prior.end)
      }
      return {start,end:start + job.days + (key === 'preview' && id === delay ? days : 0)}
    }
    const base = calculate('base'), preview = calculate('preview')
    const delta = base && preview ? preview.end - base.end : undefined
    if (delta) affected.add(job.project)
    const dueRisk = !!(job.due && preview && Date.parse(job.due) < Date.parse(addDays(now,0)) + (preview.end-1)*86400000)
    effects.set(id,{job,base,preview,delta,dueRisk})
    for (const next of children.get(id) ?? []) {
      const degree = counts.get(next)! - 1
      counts.set(next,degree)
      if (!degree) order.push(next)
    }
  }
  if (effects.size !== parents.size) throw Error('这条依赖会形成循环，请调整方向或移除冲突的关系。')
  return { effects, affected }
}

const label = (t: Job) => `${t.name} · ${t.node} · ${t.title}`

function JobPicker({name,jobs,value,select}: {name:string; jobs:Jobs; value:string; select(id:string):void}) {
  const field = useId()
  const [query,setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const options = []
  for (const [id,task] of jobs) {
    if (id === value || !`${label(task)} ${task.project} ${task.plan}`.toLowerCase().includes(needle)) continue
    options.push(<option key={id} value={id}>{label(task)} · {task.project}/{task.plan}</option>)
    if (options.length === 60) break
  }
  const current = jobs.get(value)
  return <div className="pm-task-picker">
    <label htmlFor={field}>{name}</label>
    <input type="search" aria-label={`筛选${name}`} placeholder="按项目、计划或任务查找" value={query}
      onChange={e => {setQuery(e.target.value); select('')}} />
    <select id={field} aria-label={name} value={current ? value : ''} onChange={e => select(e.target.value)}>
      <option value="">{options.length ? '选择任务' : '无匹配任务'}</option>
      {current ? <option value={value}>{label(current)} · {current.project}/{current.plan}</option> : null}
      {options}
    </select>
    {options.length === 60 ? <small>先显示 60 项，可继续缩小搜索范围。</small> : null}
  </div>
}

function Scenario({rows,open}:Props) {
  const jobs = useMemo(() => dependencyJobs(rows),[rows])
  const [from,setFrom] = useState(''), [to,setTo] = useState(''), [edges,setEdges] = useState<Edge[]>([])
  const [delay,setDelay] = useState(''), [days,setDays] = useState(1), [error,setError] = useState('')
  if (new Set([...jobs.values()].map(t => t.project)).size < 2) return <small>需要至少两个项目有可见的在办任务。可切换到全部活跃项目。</small>
  if (edges.some(([a,b]) => !jobs.has(a) || !jobs.has(b))) return <small>任务可见范围已变化，请重新打开推演。</small>
  const now = new Date()
  const {effects, affected} = dependencyImpact(jobs,edges,delay,days,now)
  const horizon = [...effects.values()].reduce((end, effect) => Math.max(end, effect.preview?.end ?? 0), 1)
  const append = () => {
    try {
      const next: Edge[] = [...edges,[from,to]]
      dependencyImpact(jobs,next,delay,days,now)
      setEdges(next); setDelay(delay || from); setFrom(to); setTo(''); setError('')
    } catch (e) { setError(e instanceof Error ? e.message : '无法添加依赖。') }
  }
  const remove = (index: number) => {
    const remaining = edges.filter((_,i) => i !== index)
    setEdges(remaining); setError('')
    if (!remaining.some(edge => edge.includes(delay))) setDelay(remaining[0]?.[0] ?? '')
  }
  return <section className="pm-whatif">
    <small>从今天起按可见在办任务的完整工期试算，前置任务结束后次日开始，忽略外部排队和其他依赖。推演不改变派单、权限或承诺，关闭或刷新后清空。</small>
    <div className="pm-fields pf-pair">
      <JobPicker name="跨项目前置任务" jobs={jobs} value={from} select={setFrom}/>
      <span className="pf-direction" aria-hidden>→</span>
      <JobPicker name="跨项目下游任务" jobs={jobs} value={to} select={setTo}/>
    </div>
    <div className="pf-append"><button type="button" className="pm-primary" disabled={!from || !to} onClick={append}><AddIcon />添加模拟依赖</button>
      {error ? <small role="alert">{error}</small> : null}</div>
    {effects.size ? <>
      <div className="pf-links">
        {edges.map(([a,b],i) => <div className="pf-link" key={JSON.stringify([a,b])}>
          <span>{label(jobs.get(a)!)}</span><span aria-hidden>→</span><span>{label(jobs.get(b)!)}</span>
          <button type="button" aria-label={`移除第 ${i+1} 条模拟依赖`} onClick={() => remove(i)}><TrashIcon />移除</button>
        </div>)}
      </div>
      <div className="pm-fields pf-delay">
        <label>模拟延误来源<select value={delay} onChange={e => setDelay(e.target.value)}>
          {[...effects].map(([id,{job}]) => <option key={id} value={id}>{label(job)}</option>)}
        </select></label>
        <label>额外延误天数<input type="number" min={0} max={3650} value={days} onChange={e => setDays(Math.min(3650,Math.max(0,Math.trunc(+e.target.value))))}/></label>
      </div>
      <div className="pm-line pf-impact">
        <strong role="status">预计推迟 · {affected.size} 个项目（含来源）</strong>
        <div className="pf-legend"><span>原计划</span><span>推演后</span></div>
      </div>
      {[...effects.values()].some(e=>!e.preview) ? <small>缺少工期的分支及其下游未计入预计推迟项目数。</small> : null}
      <div className="pf-results">{[...effects].map(([id,{job,base,preview,delta,dueRisk}]) => <button type="button" className="pm-entry"
        data-tone={delta || dueRisk ? 'risk' : ''} key={id} onClick={() => open(job.project,job.plan,job.node)}>
        <span><b>{label(job)}</b><small>{base && preview ? `第 ${base.end} 天 → 第 ${preview.end} 天完成` : '本项或上游工期待补充'}</small></span>
        <span><b>{delta === undefined ? '待估算' : delta ? `推迟 ${delta} 天` : '未受影响'}</b>
          {job.due ? <small>{dueRisk ? '预计超过承诺' : '承诺'} {job.due}</small> : null}</span>
        <span className="pf-schedule" aria-hidden>{base && preview ? [base,preview].map((period,index) =>
          <i key={index} style={{marginLeft:`${100*period.start/horizon}%`, width:`${100*(period.end-period.start)/horizon}%`}} />) : null}</span>
        <NextIcon />
      </button>)}</div>
    </> : null}
  </section>
}

export function ProjectDependencies(props:Props) {
  const [expanded,setExpanded] = useState(false)
  return <details className="pf-panel" onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary className="pf-heading">
      <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
        <rect x="2" y="3" width="8" height="6" rx="1.5" /><rect x="14" y="15" width="8" height="6" rx="1.5" />
        <path d="M6 9v7q0 2 2 2h6m-3-3 3 3-3 3" />
      </svg>
      <span>跨项目依赖推演</span><DownIcon />
    </summary>
    {expanded ? <Scenario {...props} /> : null}
  </details>
}
