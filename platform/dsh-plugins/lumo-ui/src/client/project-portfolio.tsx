import { useEffect, useState } from 'react'
import { analyzePlan, money, PlanScopeError, readPlans, type Actor, type Plan } from './project-plan.ts'
import { executionID, type RemoteRequest } from './chat-remote-api.ts'
import type { ProjectDirectoryResponse } from './project-directory-panel.tsx'
import { BackIcon, NextIcon, RefreshIcon } from './chat-icons.tsx'

interface Project { id: string; name: string; plans?: Plan[] }
interface Assignment {
  project: string; name: string; plan: string; node: string; title: string; priority: number
  due: string; worker: string; state: string; queued: boolean
}
interface Summary {
  id: string; name: string; count: number; done: number; risks: number; limited: boolean
  unavailable: boolean; cost?: number; assignments: Assignment[]
}

function summary({ id, name }: Project): Summary {
  return { id, name, count: 0, done: 0, risks: 0, limited: false, unavailable: false, assignments: [] }
}

// Fold each page immediately. A directory scan need not retain instructions,
// acceptance criteria, proposals, or receipts for every plan in the realm.
function accumulate(result: Summary, plans: Plan[]) {
  for (const plan of plans) {
    const { rows, reminders, completed, spent } = analyzePlan(plan)
    result.count += rows.length; result.done += completed.length; result.risks += reminders.length
    result.limited ||= rows.some(r => r.restricted)
    if (spent !== undefined) result.cost = (result.cost ?? 0) + spent
    for (const { n, b, done, restricted, state } of rows) {
      if (done || restricted || !b.worker || !['ASSIGNED', 'QUEUED', 'RUNNING', 'CANCELLING'].includes(b.state ?? '')) continue
      result.assignments.push({ project: result.id, name: result.name, plan: plan.id, node: n.id, title: n.title,
        priority: n.priority, due: n.due, worker: b.worker, state, queued: b.state === 'QUEUED' })
    }
  }
}

function compareProjects(rows: Summary[]) {
  const workers = new Map<string, Set<string>>(), occupied = new Map<string, Assignment[]>()
  for (const row of rows) for (const task of row.assignments) {
    if (!workers.has(task.worker)) workers.set(task.worker, new Set())
    workers.get(task.worker)!.add(task.project)
    if (!occupied.has(task.worker)) occupied.set(task.worker, [])
    occupied.get(task.worker)!.push(task)
  }
  const shared = [...workers].filter(([, ids]) => ids.size > 1)
  const suggestions = shared.map(([worker]) => {
    const tasks = occupied.get(worker)!.sort((a, b) => b.priority - a.priority || (a.due || '9999-99-99').localeCompare(b.due || '9999-99-99'))
    const queued = tasks.filter(t => t.queued)
    const priorityGap = queued.some(q => tasks.some(t => !t.queued && t.project !== q.project && t.priority < q.priority))
    return { worker, tasks, queued, priorityGap }
  }).sort((a, b) => Number(b.priorityGap) - Number(a.priorityGap) || b.queued.length - a.queued.length)
  return { rows, shared, suggestions }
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

export async function scanPortfolio(request: RemoteRequest, actor: Actor, offset: number, all: boolean, signal: AbortSignal, progress: (count: number, total: number) => void) {
  const rows: Summary[] = [], seen = new Set<string>(), limit = all ? 60 : 12
  let total: number | undefined, more = true, start = all ? 0 : offset
  while (more) {
    signal.throwIfAborted()
    const directory = await request<ProjectDirectoryResponse>(`/lumo/api/projects/directory?status=active&limit=${limit}&offset=${start}&sort=${all ? 'name' : 'recent'}`, { signal, cache: 'no-store' })
    if (directory.viewer?.realm !== actor.realm || directory.viewer.userId !== actor.userId) throw new PlanScopeError('项目身份已变化')
    if (!Array.isArray(directory.projects) || !Number.isSafeInteger(directory.total) || directory.total < 0 || directory.offset !== start
      || directory.projects.length > limit || typeof directory.hasMore !== 'boolean' || (directory.hasMore && !directory.projects.length)
      || (total !== undefined && directory.total !== total)) throw Error('项目目录已变化，请刷新项目组合')
    total = directory.total
    for (const p of directory.projects) {
      if (!executionID(p.id) || p.status !== 'active' || typeof p.name !== 'string' || seen.has(p.id)) throw Error('项目目录已变化，请刷新项目组合')
      seen.add(p.id)
    }
    for (let i = 0; i < directory.projects.length; i += 3) {
      signal.throwIfAborted()
      const batch = directory.projects.slice(i, i + 3)
      rows.push(...await Promise.all(batch.map(project => readProject(request, actor, project, signal))))
      signal.throwIfAborted()
      progress(rows.length, total)
    }
    more = directory.hasMore
    if (!all) break
    start += directory.projects.length
    if (more && (start >= total || start > 100000) || !more && start !== total) throw Error('目录扫描未完成，请刷新或切回当前页')
  }
  return { ...compareProjects(rows), more }
}

interface Props { request: RemoteRequest; actor: Actor; open(id: string, plan?: string, node?: string): void }
export function ProjectPortfolio(props: Props) {
  return <ScopedPortfolio key={JSON.stringify([props.actor.realm, props.actor.userId])} {...props} />
}

function ScopedPortfolio({ request, actor, open }: Props) {
  const [expanded, setExpanded] = useState(false), [all, setAll] = useState(false), [offset, setOffset] = useState(0), [epoch, setEpoch] = useState(0)
  const [data, setData] = useState<Awaited<ReturnType<typeof scanPortfolio>>>(), [error, setError] = useState(''), [progress, setProgress] = useState('')
  const [query, setQuery] = useState('')
  useEffect(() => {
    setData(undefined); setError(''); setProgress('')
    if (!expanded) return
    const controller = new AbortController(), { signal } = controller
    let busy = true
    void scanPortfolio(request, actor, offset, all, signal, (count, total) => setProgress(`${count} / ${total}`))
      .then(result => { if (!signal.aborted) setData(result) })
      .catch(e => { if (!signal.aborted) { setError(String(e)); controller.abort() } })
      .finally(() => { busy = false })
    const refresh = () => { if (!busy && !document.hidden) setEpoch(v => v + 1) }
    const offline = () => { controller.abort(); busy = false; setData(undefined); setError('项目组合已断开连接') }
    window.addEventListener('focus', refresh); window.addEventListener('online', refresh); window.addEventListener('offline', offline)
    const timer = window.setInterval(refresh, all ? 180000 : 60000)
    return () => { controller.abort(); window.removeEventListener('focus', refresh); window.removeEventListener('online', refresh); window.removeEventListener('offline', offline); window.clearInterval(timer) }
  }, [actor.realm, actor.userId, offset, epoch, expanded, all, request])
  const incomplete = data?.rows.filter(r => r.unavailable || r.limited).length ?? 0
  const filtered = data?.rows.filter(r => r.name.toLowerCase().includes(query.trim().toLowerCase())) ?? []
  return <details className="pm-portfolio" onToggle={e => setExpanded(e.currentTarget.open)}><summary>项目组合与资源占用</summary>
    {expanded ? <div className="pm-work">
      <div className="pm-line"><div className="pm-tabs">
        <button type="button" aria-pressed={!all} onClick={() => setAll(false)}>当前页</button>
        <button type="button" aria-pressed={all} onClick={() => setAll(true)}>全部活跃项目</button>
      </div><button type="button" className="pm-icon" title="刷新项目组合" aria-label="刷新项目组合" onClick={() => setEpoch(v => v + 1)}><RefreshIcon /></button></div>
      {error ? <p role="alert">{error}</p> : !data ? <small role="status">读取项目组合… {progress}</small> : <>
        <small role="status">{data.rows.length} 个项目 · {data.shared.length} 位共用执行者{incomplete ? ` · ${incomplete} 个项目数据不完整` : ' · 仅含可见任务'}</small>
        {data.suggestions.map(({ worker, tasks, queued, priorityGap }) => <details key={worker}>
          <summary>{worker} · {tasks.length} 项在办 · {queued.length} 项排队{priorityGap ? ' · 高优先级任务等待中' : ''}</summary>
          {tasks.map(t => <button type="button" className="pm-entry" data-tone={priorityGap && t.queued ? 'risk' : ''} key={JSON.stringify([t.project, t.plan, t.node])} onClick={() => open(t.project, t.plan, t.node)}>
            <span><b>{t.name} · {t.title}</b><small>优先级 {t.priority} · {t.due || '未排期'}</small></span><span><b>{t.state}</b></span><NextIcon />
          </button>)}
        </details>)}
        {data.rows.length ? <input type="search" aria-label="筛选组合项目" placeholder="筛选项目名称" value={query} onChange={e => setQuery(e.target.value)} /> : null}
        {!filtered.length ? <small>{data.rows.length ? '没有匹配项目' : offset && !all ? '本页暂无项目' : '暂无活跃项目'}</small> : null}
        {filtered.map(r => <button type="button" className="pm-entry" key={r.id} onClick={() => open(r.id)}>
          <span><b>{r.name}</b><small>{r.unavailable ? '计划读取失败或无权限' : `${r.done}/${r.count} 已验收${r.limited ? ' · 部分任务受限' : ''}`}</small></span>
          {r.unavailable ? <span /> : <span><b>{r.risks} 项待处理</b><small>{money(r.cost)}</small></span>}<NextIcon />
        </button>)}
        {!all && (data.more || offset > 0) ? <div className="pm-actions"><button type="button" disabled={!offset} onClick={() => setOffset(offset - 12)}><BackIcon />上一组</button><button type="button" disabled={!data.more} onClick={() => setOffset(offset + 12)}>下一组<NextIcon /></button></div> : null}
      </>}
    </div> : null}
  </details>
}
