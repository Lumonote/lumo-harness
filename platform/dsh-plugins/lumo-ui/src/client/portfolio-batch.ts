import { ApiError } from './api.ts'
import { executionID, type RemoteRequest } from './chat-remote-api.ts'
import { PlanScopeError, runLabel, type Actor } from './project-plan.ts'
import type { PortfolioSummary } from './project-portfolio.tsx'

interface Batch {
  user: string
  realm: string
  paginate: boolean
  projects?: PortfolioSummary[]
  next_cursor?: string
  snapshot?: string
  unchanged?: boolean
}
const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0

interface Page { rows: PortfolioSummary[]; next: string; snapshot: string }
export type PortfolioCache = Map<string,Page>
export interface PortfolioRefresh {
  environment: string
  previous: PortfolioCache
  current: PortfolioCache
}
type Project = {id:string;name:string}

function validateRows(batch: Batch, projects: Project[]) {
  if (!Array.isArray(batch.projects) || batch.projects.length !== projects.length) throw Error('项目组合响应无效')
  return batch.projects.map((row,index) => {
    const project = projects[index]!
    if (row?.id !== project.id) throw new PlanScopeError('项目目录已变化')
    if (![row.count,row.done,row.risks].every(count) || row.done + row.risks > row.count || typeof row.limited !== 'boolean'
      || (row.cost !== undefined && !Number.isFinite(row.cost)) || !Array.isArray(row.assignments) || row.assignments.length > row.count) throw Error('项目统计无效')
    const seen = new Set<string>()
    const assignments = row.assignments.map(a => {
      const key = JSON.stringify([a?.plan,a?.node])
      if (!a || seen.has(key) || !executionID(a.plan) || !executionID(a.node) || !executionID(a.worker)
        || typeof a.title !== 'string' || !['ASSIGNED','QUEUED','RUNNING','CANCELLING'].includes(a.state)
        || !count(a.priority) || a.priority > 9 || !count(a.days) || !count(a.downstream)
        || (a.machine !== undefined && !executionID(a.machine)) || typeof a.due !== 'string') throw Error('资源占用无效')
      seen.add(key)
      return { ...a, project: project.id, name: project.name, state: runLabel(a.state), queued: a.state === 'QUEUED' }
    })
    return { ...row, name: project.name, unavailable: false, assignments }
  })
}

// Pages contain disjoint plans. Accumulate into fresh arrays so a cancelled
// scan cannot mutate a previously validated page or the current UI.
export async function readPortfolioBatch(request: RemoteRequest, actor: Actor, projects: Project[], signal: AbortSignal, refresh?: PortfolioRefresh): Promise<PortfolioSummary[] | undefined> {
  if (!projects.length) return []
  if (projects.length > 12 || new Set(projects.map(p => p.id)).size !== projects.length || projects.some(p => !executionID(p.id))) throw Error('项目目录无效')
  const params = new URLSearchParams()
  for (const p of projects) params.append('project',p.id)
  const total: PortfolioSummary[] = projects.map(({id,name}) => ({id,name,count:0,done:0,risks:0,limited:false,unavailable:false,assignments:[]}))
  const seen = new Set<string>(), assignments = new Set<string>()
  const pending: PortfolioCache = new Map()
  let cursor = ''
  while (true) {
    signal.throwIfAborted()
    if (seen.has(cursor) || seen.size > 250000) throw Error('项目组合分页已失效，请刷新')
    seen.add(cursor)
    if (cursor) params.set('cursor',cursor)
    const key = JSON.stringify([refresh?.environment,actor.realm,actor.userId,projects.map(p=>[p.id,p.name]),cursor])
    const previous = refresh?.previous.get(key)
    if (previous) params.set('known',previous.snapshot)
    else params.delete('known')
    let batch: Batch
    try {
      batch = await request<Batch>(`/lumo/api/projects/portfolio/summary?${params}`, {signal,cache:'no-store'})
    } catch (error) {
      signal.throwIfAborted()
      // A revoked project may force individual reads, but never include an
      // earlier page of partial results after a denial or protocol downgrade.
      if (error instanceof ApiError && [403,404,405].includes(error.status)) return undefined
      throw error
    }
    signal.throwIfAborted()
    if (batch?.realm !== actor.realm || batch.user !== actor.userId) throw new PlanScopeError('账号已变化，请刷新项目组合')
    // Legacy servers may include partial rows together with the fallback flag.
    if (batch.paginate === true && batch.next_cursor === undefined && batch.snapshot === undefined && batch.unchanged === undefined) return undefined
    const next = batch.next_cursor ?? ''
    if (batch.paginate !== Boolean(next) || (batch.next_cursor !== undefined && (typeof next !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/u.test(next)))
      || (batch.snapshot !== undefined && (typeof batch.snapshot !== 'string' || !/^[a-f0-9]{64}$/u.test(batch.snapshot)))
      || (batch.unchanged !== undefined && typeof batch.unchanged !== 'boolean')) throw Error('项目组合分页响应无效')
    if (batch.unchanged && (!previous || previous.snapshot !== batch.snapshot || previous.next !== next || batch.projects !== undefined)) throw new PlanScopeError('项目组合版本已变化')
    const rows = batch.unchanged ? previous!.rows : validateRows(batch,projects)
    if (batch.snapshot && refresh && refresh.current.size + pending.size < 100) pending.set(key,{rows,next,snapshot:batch.snapshot})
    for (const [i,row] of rows.entries()) {
      const target = total[i]!
      target.count += row.count
      target.done += row.done
      target.risks += row.risks
      target.limited ||= row.limited
      if (row.cost !== undefined) target.cost = (target.cost ?? 0) + row.cost
      if (!count(target.count) || !Number.isFinite(target.cost ?? 0)) throw Error('项目统计无效')
      for (const item of row.assignments) {
        const task = JSON.stringify([item.project,item.plan,item.node])
        if (assignments.has(task)) throw Error('项目组合任务重复，请刷新')
        assignments.add(task)
        target.assignments.push(item)
      }
    }
    if (!next) {
      if (refresh) for (const [id,page] of pending) refresh.current.set(id,page)
      return total
    }
    cursor = next
  }
}
