import { useEffect, useRef, useState } from 'react'
import { analyzePlan, money, PlanScopeError, readPlans, type Actor, type Plan } from './project-plan.ts'
import { executionID, type RemoteRequest } from './chat-remote-api.ts'
import type { ProjectDirectoryResponse } from './project-directory-panel.tsx'
import { projectQueue, waitingCounts } from './plan-advice.ts'
import { ProjectDependencies } from './project-dependencies.tsx'
import { readPortfolioBatch, type PortfolioCache } from './portfolio-batch.ts'
import { PortfolioTrend, portfolioScope } from './portfolio-trend.tsx'
import './plan-calendar.css'
import { ActivityIcon, BackIcon, DownIcon, FolderIcon, MembersIcon, NextIcon, RefreshIcon } from './chat-icons.tsx'
import './project-portfolio.css'

interface Project { id: string; name: string; plans?: Plan[] }
interface Assignment {
  project: string; name: string; plan: string; node: string; title: string; priority: number
  due: string; worker: string; state: string; queued: boolean; machine?: string; days?: number; downstream?: number
}
export interface PortfolioSummary {
  id: string; name: string; count: number; done: number; risks: number; limited: boolean
  unavailable: boolean; cost?: number; assignments: Assignment[]
}

function summary({ id, name }: Project): PortfolioSummary {
  return { id, name, count: 0, done: 0, risks: 0, limited: false, unavailable: false, assignments: [] }
}

// Fold each page immediately. A directory scan need not retain instructions,
// acceptance criteria, proposals, or receipts for every plan in the realm.
function accumulate(result: PortfolioSummary, plans: Plan[]) {
  for (const plan of plans) {
    const { rows, reminders } = analyzePlan(plan)
    const downstream = waitingCounts(rows)
    result.risks += reminders.length
    for (const { n, b, done, restricted, state } of rows) {
      if (restricted) { result.limited = true; continue }
      result.count++
      if (b.cost !== undefined) result.cost = (result.cost ?? 0) + b.cost
      if (done) { result.done++; continue }
      if (!b.worker || !['ASSIGNED', 'QUEUED', 'RUNNING', 'CANCELLING'].includes(b.state ?? '')) continue
      result.assignments.push({ project: result.id, name: result.name, plan: plan.id, node: n.id, title: n.title,
        priority: n.priority, due: n.due, worker: b.worker, state, queued: b.state === 'QUEUED', days: n.days,
        downstream: downstream(n.id), ...(b.node ? { machine:b.node } : {}) })
    }
  }
}

function groupAssignments(occupied: Map<string, Assignment[]>) {
  return [...occupied].map(([worker, tasks]) => {
    tasks.sort((a,b) => b.priority - a.priority || (a.due || '9999-99-99').localeCompare(b.due || '9999-99-99')
      || (b.downstream ?? 0) - (a.downstream ?? 0))
    const queued = tasks.filter(t => t.queued)
    // Two lowest-priority busy slots in distinct projects suffice to find
    // any cross-project inversion; avoid comparing every pair in a long queue.
    const last = tasks.findLast(t => !t.queued)
    const other = last && tasks.findLast(t => !t.queued && t.project !== last.project)
    const urgent = queued.find(q => q.priority > ((q.project === last?.project ? other : last)?.priority ?? Infinity))
    const projects = new Set(tasks.map(t => t.project))
    return { worker, tasks, queued, priorityGap:!!urgent, urgent, projects }
  }).sort((a,b) => Number(b.priorityGap) - Number(a.priorityGap) || b.queued.length - a.queued.length || b.tasks.length - a.tasks.length || a.worker.localeCompare(b.worker))
}

function compareProjects(rows: PortfolioSummary[]) {
  const occupied = new Map<string, Assignment[]>(), devices = new Map<string, Assignment[]>()
  for (const row of rows) for (const task of row.assignments) {
    if (!occupied.has(task.worker)) occupied.set(task.worker, [])
    occupied.get(task.worker)!.push(task)
    if (task.machine) {
      if (!devices.has(task.machine)) devices.set(task.machine, [])
      devices.get(task.machine)!.push(task)
    }
  }
  const workers = groupAssignments(occupied)
  const suggestions = workers.filter(r => r.projects.size > 1)
  const shared = suggestions.map(({worker,projects}) => [worker,projects] as const)
  return { rows, shared, suggestions, workers, machines:groupAssignments(devices) }
}

export function portfolioRows(projects: Project[]) {
  return compareProjects(projects.map(project => {
    const row = summary(project)
    if (project.plans) accumulate(row, project.plans)
    else row.unavailable = true
    return row
  }))
}

async function readProject(request: RemoteRequest, actor: Actor, project: Project, signal: AbortSignal) {
  const row = summary(project), ids = new Set<string>()
  try {
    while (!signal.aborted) {
      const page = await readPlans(request, project.id, new URLSearchParams({ offset: String(ids.size) }), signal, actor)
      if (page.more && !page.plans.length || page.plans.length > 20) throw Error('计划分页无效')
      for (const p of page.plans) {
        if (ids.has(p.id)) throw Error('计划目录已变化')
        ids.add(p.id)
      }
      accumulate(row, page.plans)
      if (!page.more) return row
      if (ids.size > 1000000) throw Error('计划分页超出限制')
    }
  } catch (e) {
    if (signal.aborted || e instanceof PlanScopeError) throw e
  }
  return { ...summary(project), unavailable: true }
}

export async function scanPortfolio(request: RemoteRequest, actor: Actor, offset: number, all: boolean, signal: AbortSignal, progress: (count: number, total: number) => void,
  cache?: {previous: PortfolioCache; current: PortfolioCache; onEnvironment?(environment: string | undefined): void}) {
  let environment: string | undefined
  const rows: PortfolioSummary[] = [], seen = new Set<string>(), limit = all ? 60 : 12
  let total: number | undefined, more = true, start = all ? 0 : offset
  while (more) {
    signal.throwIfAborted()
    const directory = await request<ProjectDirectoryResponse>(`/lumo/api/projects/directory?status=active&limit=${limit}&offset=${start}&sort=${all ? 'name' : 'recent'}`, { signal, cache: 'no-store' })
    signal.throwIfAborted()
    if (directory.viewer?.realm !== actor.realm || directory.viewer.userId !== actor.userId) throw new PlanScopeError('项目身份已变化')
    if (directory.portfolio_scope !== undefined && (typeof directory.portfolio_scope !== 'string' || !/^[a-f0-9]{64}$/u.test(directory.portfolio_scope))) throw new PlanScopeError('项目环境无效')
    if (total !== undefined && environment !== directory.portfolio_scope) throw new PlanScopeError('项目环境已变化')
    environment = directory.portfolio_scope
    if (total === undefined) cache?.onEnvironment?.(environment)
    if (!Array.isArray(directory.projects) || !Number.isSafeInteger(directory.total) || directory.total < 0 || directory.offset !== start
      || directory.projects.length > limit || typeof directory.hasMore !== 'boolean' || (directory.hasMore && !directory.projects.length)
      || (total !== undefined && directory.total !== total)) throw Error('项目目录已变化，请刷新项目组合')
    total = directory.total
    for (const p of directory.projects) {
      if (!executionID(p.id) || p.status !== 'active' || typeof p.name !== 'string' || seen.has(p.id)) throw Error('项目目录已变化，请刷新项目组合')
      seen.add(p.id)
    }
    for (let i = 0; i < directory.projects.length; i += 12) {
      signal.throwIfAborted()
      const batch = directory.projects.slice(i, i + 12)
      const combined = directory.portfolio_batch === true ? await readPortfolioBatch(request, actor, batch, signal, cache && environment ? {...cache,environment} : undefined) : undefined
      if (combined) {
        signal.throwIfAborted()
        rows.push(...combined)
        progress(rows.length, total)
        continue
      }
      for (let j = 0; j < batch.length; j += 3) {
        signal.throwIfAborted()
        rows.push(...await Promise.all(batch.slice(j,j+3).map(project => readProject(request, actor, project, signal))))
        signal.throwIfAborted()
        progress(rows.length, total)
      }
    }
    more = directory.hasMore
    if (!all) break
    start += directory.projects.length
    if (more && (start >= total || start > 100000) || !more && start !== total) throw Error('目录扫描未完成，请刷新或切回当前页')
  }
  return { ...compareProjects(rows), more, environment }
}

interface Props { request: RemoteRequest; actor: Actor; open(id: string, plan?: string, node?: string): void }
export function ProjectPortfolio(props: Props) {
  return <ScopedPortfolio key={JSON.stringify([props.actor.realm, props.actor.userId])} {...props} />
}

function ScopedPortfolio({ request, actor, open }: Props) {
  const [expanded, setExpanded] = useState(false), [all, setAll] = useState(false), [offset, setOffset] = useState(0), [epoch, setEpoch] = useState(0)
  const [data, setData] = useState<Awaited<ReturnType<typeof scanPortfolio>>>(), [error, setError] = useState(''), [progress, setProgress] = useState('')
  const [query, setQuery] = useState(''), [pageSize,setPageSize] = useState(60)
  const pages = useRef<PortfolioCache>(new Map())
  const environment = useRef<string | undefined>(undefined)
  const [refreshing, setRefreshing] = useState(false)
  useEffect(() => {
    setError(''); setProgress('')
    const invalidate = () => { pages.current.clear(); setData(undefined); setRefreshing(false) }
    if (!expanded) { invalidate(); return }
    const current: PortfolioCache = new Map()
    setRefreshing(true)
    const controller = new AbortController(), { signal } = controller
    let busy = true
    // A desktop BFF can switch clusters while keeping the same realm/user.
    // Hide the previous scope as soon as the directory reports that change.
    const onEnvironment = (next: string | undefined) => {
      if (environment.current === next) return
      environment.current = next
      pages.current.clear()
      setData(undefined); setQuery(''); setPageSize(60)
    }
    void scanPortfolio(request, actor, offset, all, signal, (count, total) => setProgress(`${count} / ${total}`), {previous: pages.current,current,onEnvironment})
      .then(result => {
        if (signal.aborted) return
        pages.current = current
        setData(result)
        setRefreshing(false)
      })
      .catch(e => { if (!signal.aborted) { invalidate(); setError(String(e)); controller.abort() } })
      .finally(() => { busy = false })
    const refresh = () => { if (!busy && !document.hidden) setEpoch(v => v + 1) }
    const offline = () => { controller.abort(); busy = false; invalidate(); setError('项目组合已断开连接') }
    window.addEventListener('focus', refresh); window.addEventListener('online', refresh); window.addEventListener('offline', offline)
    const timer = window.setInterval(refresh, all ? 180000 : 60000)
    return () => { controller.abort(); window.removeEventListener('focus', refresh); window.removeEventListener('online', refresh); window.removeEventListener('offline', offline); window.clearInterval(timer) }
  }, [actor.realm, actor.userId, offset, epoch, expanded, all, request])
  const changeView = (every: boolean, next: number) => {
    if (all === every && offset === next) return
    pages.current.clear()
    setData(undefined); setAll(every); setOffset(next)
  }
  const storage = data && portfolioScope(actor,data.environment,all,data.rows)
  const incomplete = data?.rows.filter(r => r.unavailable || r.limited).length ?? 0
  const filtered = data?.rows.filter(r => r.name.toLowerCase().includes(query.trim().toLowerCase())) ?? []
  return <details className="pm-portfolio pf-overview" onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary className="pf-heading"><FolderIcon /><span>项目组合与资源占用</span><DownIcon /></summary>
    {expanded ? <div className="pm-work">
      <div className="pf-toolbar">
        <div className="pm-tabs">
          <button type="button" aria-pressed={!all} onClick={() => changeView(false,offset)}>当前页</button>
          <button type="button" aria-pressed={all} onClick={() => changeView(true,offset)}>全部活跃项目</button>
        </div>
        <button type="button" className="pm-icon" title="刷新项目组合" aria-label="刷新项目组合" onClick={() => setEpoch(v => v + 1)}><RefreshIcon /></button>
        {data ? <small role="status"><b>{data.rows.length} 个项目</b><b>{data.shared.length} 位共用执行者</b>
          {refreshing ? <span>更新中… {progress}</span> : null}
          {incomplete ? <span className="pf-alert">{incomplete} 个项目数据不完整</span> : '仅含可见任务'}</small> : null}
      </div>
      {error ? <p role="alert">{error}</p> : !data ? <small role="status">读取项目组合… {progress}</small> : <>
        <ProjectDependencies key={JSON.stringify([data.environment,offset,all])} rows={data.rows} open={open} storage={storage} />
        {storage ? <PortfolioTrend key={storage} storage={storage} rows={data.rows} /> : null}
        <ResourcePressure key={data.environment} data={data} open={open} />
        <section className="pf-panel">
          <div className="pm-line pf-header">
            <h3 className="pf-heading"><ActivityIcon />项目进展</h3>
            {data.rows.length ? <input type="search" aria-label="筛选组合项目" placeholder="筛选项目名称" value={query} onChange={e => { setQuery(e.target.value); setPageSize(60) }} /> : null}
          </div>
          {!filtered.length ? <small>{data.rows.length ? '没有匹配项目' : offset && !all ? '本页暂无项目' : '暂无活跃项目'}</small> : null}
          {filtered.slice(0,pageSize).map(r => <button type="button" className="pm-entry" key={r.id} data-tone={r.risks ? 'risk' : ''} onClick={() => open(r.id)}>
            <span><b>{r.name}</b><small>{r.unavailable ? '计划读取失败或无权限' : `${r.done}/${r.count} 已验收${r.limited ? ' · 部分任务受限' : ''}`}</small></span>
            {r.unavailable ? <span /> : <span><b>{r.risks} 项待处理</b><small>{money(r.cost)}</small></span>}<NextIcon />
          </button>)}
          {filtered.length > pageSize ? <button type="button" onClick={() => setPageSize(n => n + 60)}>更多项目 · 剩余 {filtered.length-pageSize}</button> : null}
          {!all && (data.more || offset > 0) ? <div className="pm-actions"><button type="button" disabled={!offset} onClick={() => changeView(false,offset - 12)}><BackIcon />上一组</button><button type="button" disabled={!data.more} onClick={() => changeView(false,offset + 12)}>下一组<NextIcon /></button></div> : null}
        </section>
      </>}
    </div> : null}
  </details>
}

type Resource = ReturnType<typeof groupAssignments>[number]

function ResourcePressure({data,open}: { data: ReturnType<typeof compareProjects>; open: Props['open'] }) {
  const [view, setView] = useState<'共用资源'|'全部执行者'|'执行节点'>('共用资源')
  const [limit,setLimit] = useState(20)
  const [query,setQuery] = useState('')
  const groups = view === '共用资源' ? data.suggestions : view === '执行节点' ? data.machines : data.workers
  const visible = groups.filter(g => g.worker.toLowerCase().includes(query.trim().toLowerCase()))
  const peak = visible.reduce((largest,g) => Math.max(largest,g.tasks.length),0)
  return <section className="pf-panel">
    <div className="pm-line pf-header">
      <h3 className="pf-heading"><MembersIcon />资源占用</h3>
      <div className="pm-tabs">{(['共用资源','全部执行者','执行节点'] as const).map(v =>
        <button key={v} type="button" aria-pressed={view === v} onClick={() => { setView(v); setLimit(20); setQuery('') }}>{v}</button>)}</div>
    </div>
    {groups.length > 10 || query ? <input type="search" aria-label="筛选执行资源" placeholder="按执行者或节点标识筛选" value={query} onChange={e => {setQuery(e.target.value); setLimit(20)}} /> : null}
    {peak ? <div className="pm-line pf-caption">
      <small>横条比较可见任务数量。{view === '执行节点' ? '已排除尚未分配节点的任务。' : '共用执行者不一定是排队原因。'}</small>
      <div className="pf-legend"><span>在办</span><span>排队</span></div>
    </div> : <small>当前范围无匹配的{view}</small>}
    {visible.slice(0,limit).map(group => <ResourceGroup key={JSON.stringify([view,group.worker])} group={group} peak={peak} open={open}/>)}
    {visible.length > limit ? <button type="button" onClick={() => setLimit(n => n + 20)}>更多执行资源 · 剩余 {visible.length-limit}</button> : null}
  </section>
}

function ResourceGroup({group,peak,open}: { group:Resource; peak:number; open: Props['open'] }) {
  const [expanded,toggle] = useState(false), [limit,setLimit] = useState(20)
  const { worker, tasks, queued, urgent } = group
  const occupant = urgent && tasks.findLast(t => !t.queued && t.project !== urgent.project && t.priority < urgent.priority)
  const minimum = Math.max(1, tasks.length - queued.length)
  const [capacity, setCapacity] = useState(0)
  const activeCapacity = capacity >= minimum && capacity <= tasks.length ? capacity : 0
  const simulation = activeCapacity ? projectQueue(tasks, activeCapacity) : undefined
  const faster = simulation && capacity < 100 ? projectQueue(tasks, capacity+1) : undefined
  return <details className="pf-resource" open={expanded}>
    <summary onClick={e => { e.preventDefault(); toggle(!expanded) }}>
      <b>{worker}</b>
      {urgent ? <span className="pf-alert">高优先级任务等待中</span> : null}
      <span className="pf-count">{tasks.length-queued.length} 项在办 · {queued.length} 项排队</span><DownIcon />
      <span className="pm-capacity-bar" aria-hidden><i style={{width:`${100*(tasks.length-queued.length)/peak}%`}} />
        <i style={{width:`${100*queued.length/peak}%`}} /></span>
    </summary>
    {expanded ? <>
      {urgent && occupant ? <section className="pf-conflict" aria-label="跨项目资源冲突建议">
        <b>{urgent.name} 的 {urgent.node} 正在排队，优先级 {urgent.priority}，影响 {urgent.downstream ?? 0} 项下游任务。</b>
        <small>{occupant.name} 的 {occupant.node} 占用同一资源，优先级 {occupant.priority}。先核对排队原因和剩余名额，再与在办任务负责人确认交付时间。可在计划修订中调整尚未派发的任务。</small>
        <div className="pm-actions">
          <button type="button" className="pm-primary" onClick={() => open(urgent.project,urgent.plan,urgent.node)}>核对排队任务</button>
          <button type="button" onClick={() => open(occupant.project,occupant.plan,occupant.node)}>查看资源占用任务</button>
          {minimum < 100 ? <button type="button" onClick={() => setCapacity(minimum)}>试算增加名额</button> : null}
        </div>
      </section> : null}
      {queued.length && minimum <= 100 ? <div className="pm-actions pm-queue">
        <label>模拟资源名额<select value={activeCapacity} onChange={e => setCapacity(+e.target.value)}>
          <option value={0}>不试算</option>
          {Array.from({length:Math.min(tasks.length,100)-minimum+1},(_,i) => <option key={i} value={minimum+i}>{minimum+i} 个</option>)}
        </select></label>
        {activeCapacity ? <small role="status">{simulation ?
          `可见任务需 ${simulation.days} 天${faster && faster.days < simulation.days ? ' · 增加 1 个名额可缩短 ' + (simulation.days-faster.days) + ' 天' : ''}。保留已派名额，按完整工期、优先级和承诺日期推演，同级同日按项目轮换。仅供比较。`
          : '缺少工期或可用名额，无法推演等待时间。'}</small> : null}
      </div> : null}
      {tasks.slice(0,limit).map(t => {
        const time = simulation?.times.get(t)
        return <button type="button" className="pm-entry" data-tone={urgent === t ? 'risk' : ''} key={JSON.stringify([t.project,t.plan,t.node])} onClick={() => open(t.project, t.plan, t.node)}>
        <span><b>{t.name} · {t.title}</b><small>优先级 {t.priority} · {t.due || '未排期'}{t.days ? ` · 工期 ${t.days} 天` : ''}{t.downstream ? ` · ${t.downstream} 项下游等待` : ''}</small>
          {time && simulation ? <>
            <small>试算{t.queued ? `等待 ${time.start} 天 · ` : ' · '}第 {time.end} 天完成</small>
            <span className="pm-capacity-bar" aria-hidden><i style={{marginLeft:`${100*time.start/simulation.days}%`,width:`${100*(time.end-time.start)/simulation.days}%`}} /></span>
          </> : null}
        </span>
        <span><b>{t.state}</b><small>{t.worker}{t.machine ? ` · ${t.machine}` : ''}</small></span><NextIcon />
      </button>})}
      {tasks.length > limit ? <button type="button" onClick={() => setLimit(n => n + 20)}>查看更多任务</button> : null}
    </> : null}
  </details>
}
