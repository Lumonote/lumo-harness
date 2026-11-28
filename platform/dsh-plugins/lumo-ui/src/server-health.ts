/** Public, bounded readiness metadata. Never includes accounts, tokens, URLs or project data. */
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'

export const SERVER_HEALTH_PATH = '/lumo/healthz'
export interface ServerHealthConfig {
  deploymentMode: 'local' | 'standalone' | 'cluster'
  clusterStatus: string
  schedulerUrl: string
  projectsUrl: string
  registryUrl: string
}
export interface ServerHealth {
  schema: 1
  service: 'lumo-server'
  version: string
  dshSha: string
  mode: ServerHealthConfig['deploymentMode']
  ready: boolean
  executionReady: boolean
  dependencies: Record<string, boolean>
}
const VERSION = /^[0-9A-Za-z.+-]{1,40}$/u
const SHA = /^[0-9a-f]{40}$/u
function releaseIdentity(): { version: string; dshSha: string } {
  try {
    return {
      version: process.env['LUMO_SERVER_VERSION'] ?? JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version,
      dshSha: process.env['LUMO_SERVER_DSH_SHA'] ?? JSON.parse(readFileSync(new URL('../../../dsh-pin.json', import.meta.url), 'utf8')).sha,
    }
  } catch { return { version: '', dshSha: '' } }
}
export function validServerHealth(value: unknown, expected?: { version: string; dshSha: string }): value is ServerHealth {
  if (!value || typeof value !== 'object') return false
  const health = value as ServerHealth
  return health.schema === 1 && health.service === 'lumo-server' && health.ready === true && health.executionReady === true
    && VERSION.test(health.version ?? '') && SHA.test(health.dshSha ?? '')
    && (!expected || (health.version === expected.version && health.dshSha === expected.dshSha))
    && Boolean(health.dependencies && Object.keys(health.dependencies).length && Object.values(health.dependencies).every(v => v === true))
}
export async function serverHealth(config: ServerHealthConfig, get: (name: string) => unknown,
  fetcher: typeof fetch = fetch, identity = releaseIdentity()): Promise<ServerHealth> {
  const dependencies: Record<string, boolean> = {}
  for (const name of ['webServer', 'agents', 'sessions', 'agentLoop', 'tools']) dependencies[name] = get(name) !== undefined
  if (config.deploymentMode !== 'local') {
    if (config.deploymentMode === 'cluster') dependencies['clusterConfigured'] = config.clusterStatus.toLowerCase() === 'ready'
    for (const name of ['knowledge', 'skills', 'sessionLogQuery']) dependencies[name] = get(name) !== undefined
    await Promise.all([['scheduler', config.schedulerUrl], ['projects', config.projectsUrl], ['registry', config.registryUrl]].map(async ([name, base]) => {
      try {
        if (!base) { dependencies[name!] = false; return }
        const response = await fetcher(`${base.replace(/\/$/u, '')}/healthz`, { redirect: 'error', signal: AbortSignal.timeout(1500) })
        dependencies[name!] = response.status === 200
        await response.body?.cancel()
      } catch { dependencies[name!] = false }
    }))
  }
  const ready = VERSION.test(identity.version) && SHA.test(identity.dshSha) && Object.values(dependencies).every(Boolean)
  return { schema: 1, service: 'lumo-server', ...identity, mode: config.deploymentMode, ready, executionReady: ready, dependencies }
}
export function registerServerHealth(ctx: Context, config: ServerHealthConfig): void {
  let cached: Promise<ServerHealth> | undefined, expires = 0
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: SERVER_HEALTH_PATH, auth: 'anonymous', handler: async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return }
    if (!cached || Date.now() >= expires) { expires = Date.now() + 1000; cached = serverHealth(config, name => ctx.get(name)) }
    const health = await cached
    res.writeHead(health.ready ? 200 : 503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(health))
  } }), 'lumo-ui: server identity and readiness')
}
