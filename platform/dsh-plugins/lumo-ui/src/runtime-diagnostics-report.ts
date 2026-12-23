/** Only aggregates are allowed across the server boundary or in a download.
 * Build the same closed shape on both sides. A future API field (or an
 * upstream error payload) must not silently become part of a support file. */
export const diagnosticServices = [
  'scheduler', 'projects', 'flows', 'connector', 'governance', 'collaborator',
  'registry', 'session-control', 'llm-gateway', 'usage-ledger', 'edge-gateway', 'terminal-gateway',
] as const
export type DiagnosticService = typeof diagnosticServices[number]
export type ProbeState = 'ok' | 'failed' | 'disabled' | 'forbidden' | 'unknown'

type Row = Record<string, unknown>
const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
const version = (value: unknown) => typeof value === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc)\.\d{1,6})?$/u.test(value) ? value : null
const sha = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value) ? value : null
function isoTime(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/u.test(value)) return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}
function probe(value: unknown): ProbeState {
  return value === 'ok' || value === 'failed' || value === 'disabled' || value === 'forbidden' ? value : 'unknown'
}

export function diagnosticsReport(input: unknown) {
  const data = row(input)
  const sampledAt = isoTime(data.sampledAt)
  const mode = data.mode === 'cluster' || data.mode === 'standalone' ? data.mode : null
  if (data.schema !== 1 || !sampledAt || !mode) throw Error('无法识别诊断报告')
  const agents = row(data.agents), tasks = row(data.tasks), process = row(data.process)
  const recentIssues = (Array.isArray(tasks.recentIssues) ? tasks.recentIssues : []).slice(0, 5).flatMap(item => {
    const { state, updatedAt, agent } = row(item)
    const time = isoTime(updatedAt)
    if (!time || (state !== 'FAILED' && state !== 'BLOCKED')) return []
    return [{ state, updatedAt: time, agent: agent === true }]
  })
  const services = {} as Record<DiagnosticService, ProbeState>
  for (const name of diagnosticServices) services[name] = probe(row(data.services)[name])
  return {
    schema: 1, sampledAt, mode, clusterReady: data.clusterReady === true,
    platformVersion: version(data.platformVersion), dshVersion: version(data.dshVersion),
    targetVersion: version(data.targetVersion), targetSha: sha(data.targetSha), reportedSha: sha(data.reportedSha),
    process: { node: version(process.node), uptimeSeconds: count(process.uptimeSeconds),
      rssBytes: count(process.rssBytes), heapUsedBytes: count(process.heapUsedBytes), heapTotalBytes: count(process.heapTotalBytes) },
    services, database: probe(data.database), objectStore: probe(data.objectStore),
    storage: data.storage === 'postgres' || data.storage === 'sqlite' ? data.storage : null,
    knowledgeInstalled: data.knowledgeInstalled === true,
    agents: { state: probe(agents.state), total: count(agents.total), online: count(agents.online), activeTasks: count(agents.activeTasks) },
    tasks: { state: probe(tasks.state), sampled: count(tasks.sampled), queued: count(tasks.queued),
      agentsQueued: count(tasks.agentsQueued), agentsRunning: count(tasks.agentsRunning),
      assigned: count(tasks.assigned), running: count(tasks.running), blocked: count(tasks.blocked),
      failed: count(tasks.failed), lastFailureAt: isoTime(tasks.lastFailureAt), recentIssues },
  }
}

export type DiagnosticsReport = ReturnType<typeof diagnosticsReport>
