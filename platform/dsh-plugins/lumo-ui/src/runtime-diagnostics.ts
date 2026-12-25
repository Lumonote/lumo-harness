import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import platform from '../../../package.json' with { type: 'json' }
import pin from '../../../dsh-pin.json' with { type: 'json' }
import type { Config } from './index.ts'
import type { RequestIdentity } from './identity.ts'
import type { ObjectStoreService } from './library-services.ts'
import type { UpstreamResult } from './upstream-result.ts'
import { diagnosticServices, diagnosticsReport, type DiagnosticService, type ProbeState } from './runtime-diagnostics-report.ts'

interface DiagnosticsContext {
  config: Config
  identity: RequestIdentity
  upstream: (config: Config, identity: RequestIdentity, service: DiagnosticService, path: string, req: IncomingMessage) => Promise<UpstreamResult>
  writeJson: (res: ServerResponse, status: number, value: unknown) => void
  objectStore: ObjectStoreService | undefined
  knowledge: unknown
}

function sessionVersion(): unknown {
  try { return createRequire(import.meta.url)('@deepseek-ai/dsh-session/package.json').version }
  catch { return null }
}

function probe(result?: UpstreamResult): ProbeState {
  if (!result || result.error === 'upstream_not_configured') return 'disabled'
  if (result.status === 401 || result.status === 403) return 'forbidden'
  return result.ok ? 'ok' : 'failed'
}

async function bucket(store: ObjectStoreService | undefined, timeout: number): Promise<ProbeState> {
  if (!store) return 'disabled'
  if (!store.probeBucket) return 'unknown'
  try { return await store.probeBucket(AbortSignal.timeout(timeout)) ? 'ok' : 'failed' }
  catch { return 'failed' }
}

type Row = Record<string, unknown>
function rows(result: UpstreamResult | undefined, key: string): Row[] | null {
  if (!result?.ok || !result.data || typeof result.data !== 'object') return null
  const data = (result.data as Row)[key]
  if (!Array.isArray(data) || !data.every(item => item && typeof item === 'object' && !Array.isArray(item))) return null
  return data
}

function agentsSummary(result?: UpstreamResult) {
  const workers = rows(result, 'workers')
  if (!workers || workers.some(worker => typeof worker.worker_kind !== 'string')) return { state: result?.ok ? 'unknown' : probe(result) }
  const agents = workers.filter(worker => worker.worker_kind === 'agent')
  return {
    state: 'ok', total: agents.length,
    online: agents.filter(worker => worker.runtime_status === 'active' && worker.status === 'active').length,
    activeTasks: agents.every(worker => typeof worker.active_tasks === 'number' && Number.isSafeInteger(worker.active_tasks) && worker.active_tasks >= 0)
      ? agents.reduce((total, worker) => total + Number(worker.active_tasks), 0) : null,
  }
}

function tasksSummary(result?: UpstreamResult) {
  const tasks = rows(result, 'tasks')
  if (!tasks || tasks.some(task => typeof task.state !== 'string')) return { state: result?.ok ? 'unknown' : probe(result) }
  const count = (state: string) => tasks.filter(task => task.state === state).length
  const isAgent = (task: Row) => typeof task.assignee_worker_id === 'string' && task.assignee_worker_id.startsWith('agent:')
  const explicitAgents = tasks.filter(isAgent)
  // The no-cursor endpoint returns the most recently updated 200 visible tasks.
  return { state: 'ok', sampled: tasks.length, queued: count('QUEUED'), assigned: count('ASSIGNED'),
    agentsQueued: explicitAgents.filter(task => task.state === 'QUEUED').length,
    agentsRunning: explicitAgents.filter(task => task.state === 'RUNNING').length,
    running: count('RUNNING'), blocked: count('BLOCKED'), failed: count('FAILED'),
    recentIssues: tasks.filter(task => task.state === 'FAILED' || task.state === 'BLOCKED')
      .slice(0, 5).map(task => ({ state: task.state, updatedAt: task.updated_at, agent: isAgent(task) })),
    lastFailureAt: tasks.find(task => task.state === 'FAILED')?.updated_at }
}

export async function handleRuntimeDiagnostics(req: IncomingMessage, res: ServerResponse, pathname: string, context: DiagnosticsContext): Promise<boolean> {
  if (pathname !== '/lumo/api/ops/diagnostics') return false
  const { config, identity, upstream, writeJson } = context
  if (req.method !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return true }
  if (!identity.roles.includes('platform_admin') || !identity.realm.trim()) {
    writeJson(res, 403, { error: '仅平台管理员可查看运行诊断' }); return true
  }
  if (config.deploymentMode === 'local') { writeJson(res, 501, { error: '本机模式未连接服务器' }); return true }

  const transport = { ...config, timeoutMs: Math.max(1, Math.min(3000, Math.trunc(config.timeoutMs))) }
  const read = async (service: DiagnosticService, path: string): Promise<UpstreamResult> => {
    try { return await upstream(transport, identity, service, path, req) }
    catch { return { ok: false, status: 0, data: null } }
  }
  const cluster = config.deploymentMode === 'cluster'
  const [services, projects, workers, tasks, objectStore] = await Promise.all([
    Promise.all(diagnosticServices.map(async name => [name, probe(await read(name, '/healthz'))] as const)),
    read('projects', '/v1/projects'),
    cluster ? read('governance', '/v1/workers') : undefined,
    cluster ? read('governance', '/v1/delegations') : undefined,
    bucket(context.objectStore, transport.timeoutMs),
  ])
  const { rss, heapUsed, heapTotal } = process.memoryUsage()
  writeJson(res, 200, diagnosticsReport({
    schema: 1, sampledAt: new Date().toISOString(), mode: config.deploymentMode,
    clusterReady: cluster && config.clusterStatus.toLowerCase() === 'ready',
    platformVersion: process.env.LUMO_SERVER_VERSION ?? platform.version, dshVersion: sessionVersion(),
    targetVersion: pin.tag?.replace(/^dsh-v/u, ''), targetSha: pin.sha, reportedSha: process.env.LUMO_SERVER_DSH_SHA,
    process: { node: process.versions.node, uptimeSeconds: Math.floor(process.uptime()), rssBytes: rss, heapUsedBytes: heapUsed, heapTotalBytes: heapTotal },
    services: Object.fromEntries(services), storage: config.storageBackend,
    database: projects.ok && !rows(projects, 'projects') ? 'unknown' : probe(projects),
    objectStore, knowledgeInstalled: context.knowledge != null,
    agents: agentsSummary(workers), tasks: tasksSummary(tasks),
  }))
  return true
}
