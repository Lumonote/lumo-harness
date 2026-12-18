import { ApiError } from './api.ts'
import { executionID, type RemoteRequest } from './chat-remote-api.ts'
import { PlanScopeError, runLabel, type Actor } from './project-plan.ts'
import type { PortfolioSummary } from './project-portfolio.tsx'

interface Batch {
  user: string
  realm: string
  paginate: boolean
  projects?: PortfolioSummary[]
}
const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0

// A rolling upgrade or large batch may request the existing paged protocol.
// Never merge an unknown identity or replay cached data after a scope change.
export async function readPortfolioBatch(request: RemoteRequest, actor: Actor, projects: {id:string;name:string}[], signal: AbortSignal): Promise<PortfolioSummary[] | undefined> {
  if (!projects.length) return []
  if (projects.length > 12 || new Set(projects.map(p => p.id)).size !== projects.length || projects.some(p => !executionID(p.id))) throw Error('项目目录无效')
  const params = new URLSearchParams()
  for (const p of projects) params.append('project',p.id)
  let batch: Batch
  try {
    batch = await request<Batch>(`/lumo/api/projects/portfolio/summary?${params}`, {signal,cache:'no-store'})
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof ApiError && [403,404,405].includes(error.status)) return undefined
    throw error
  }
  signal.throwIfAborted()
  if (batch?.realm !== actor.realm || batch.user !== actor.userId) throw new PlanScopeError('账号已变化，请刷新项目组合')
  if (batch.paginate === true) return undefined
  if (batch.paginate !== false || !Array.isArray(batch.projects) || batch.projects.length !== projects.length) throw Error('项目组合响应无效')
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
