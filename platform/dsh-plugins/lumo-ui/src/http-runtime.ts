import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RequestIdentity } from './identity.ts'
import { flowRunHeaders } from './flow-run-api.ts'
import { writeUpstreamResult, type UpstreamResult } from './upstream-result.ts'
import type { Config } from './index.ts'

/** The API entry authenticates once before handing this context to domain routes.
 * Each handler returns false only when no route matched. Even an error response
 * is a handled request and must never fall through to a second writer.
 */
export interface ApiRequest {
  readonly config: Config
  readonly identity: RequestIdentity
  readonly req: IncomingMessage
  readonly res: ServerResponse
  readonly pathname: string
}

type ServiceName = 'scheduler' | 'projects' | 'flows' | 'connector' | 'governance' | 'collaborator' | 'registry' | 'session-control' | 'llm-gateway' | 'usage-ledger' | 'edge-gateway' | 'terminal-gateway'

function base(config: Config, service: ServiceName): string {
  return {
    scheduler: config.schedulerUrl,
    projects: config.projectsUrl,
    flows: config.flowsUrl,
    connector: config.connectorUrl,
    governance: config.governanceUrl,
    collaborator: config.collaboratorUrl ?? '',
    registry: config.registryUrl,
    'session-control': config.sessionControlUrl,
    'llm-gateway': config.llmGatewayUrl ?? '',
    'usage-ledger': config.usageLedgerUrl ?? '',
    'edge-gateway': config.edgeGatewayUrl ?? '',
    'terminal-gateway': config.terminalGatewayUrl ?? '',
  }[service].replace(/\/+$/u, '')
}

export function identityHeaders(config: Config, identity: RequestIdentity): Record<string, string> {
  return {
    Authorization: `Bearer ${config.controlPlaneToken}`,
    'X-Lumo-User': identity.userId,
    'X-Lumo-Realm': identity.realm,
    'X-Lumo-Roles': identity.roles.join(','),
    ...(identity.projectId === undefined ? {} : { 'X-Lumo-Project': identity.projectId }),
    ...(identity.deptId === undefined ? {} : { 'X-Lumo-Dept': identity.deptId }),
  }
}

export async function upstream(config: Config, identity: RequestIdentity, service: ServiceName, path: string, req: IncomingMessage, method = 'GET', body?: Buffer, contentType?: string): Promise<UpstreamResult> {
  const headers: Record<string, string> = {
    ...identityHeaders(config, identity),
    ...(service === 'llm-gateway' && isPlatformAdmin(identity) ? { 'X-Lumo-Role': 'admin' } : {}),
    ...(body === undefined ? {} : { 'content-type': contentType ?? req.headers['content-type']?.toString() ?? 'application/json' }),
  }
  if (method === 'POST' && ((service === 'governance' && (path === '/v1/delegations' || /^\/v1\/tasks\/[^/]+\/runs\/[^/]+\/review-tasks$/u.test(path))) || (service === 'flows' && /^\/v1\/flows\/[^/]+\/run$/u.test(path)))) {
    const key = req.headers['idempotency-key']
    if (key !== undefined) {
      if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/u.test(key)) {
        return { ok: false, status: 400, data: { error: 'invalid Idempotency-Key' } }
      }
      headers['Idempotency-Key'] = key
    }
  }
  try {
    const serviceBase = base(config, service)
    if (serviceBase === '') return { ok: false, status: 503, data: { error: `${service} 服务未配置` }, error: 'upstream_not_configured' }
    const init: RequestInit = { method, headers, redirect: 'error', signal: AbortSignal.timeout(config.timeoutMs) }
    // The browser-facing routes accept JSON only. Converting the bounded Buffer
    // to text avoids coupling Node's Buffer type to the DOM fetch BodyInit.
    if (body !== undefined) init.body = body.toString('utf8')
    const response = await fetch(`${serviceBase}${path}`, init)
    const text = await response.text()
    let data: unknown = null
    try { data = text === '' ? null : JSON.parse(text) } catch { data = text }
    return { ok: response.ok, status: response.status, data, ...(service === 'flows' ? { headers: flowRunHeaders(path, response.headers) } : {}) }
  } catch (error) {
    return { ok: false, status: 0, data: null, error: error instanceof Error ? error.message : String(error) }
  }
}

export function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

export async function readBody(req: IncomingMessage, maxBytes = 1 << 20): Promise<Buffer> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const part of req) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
    bytes += chunk.length
    if (bytes > maxBytes) throw new RangeError('request body too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export async function readJson(req: IncomingMessage, maxBytes = 1 << 20, allowEmpty = false): Promise<Record<string, unknown>> {
  const body = await readBody(req, maxBytes)
  if (allowEmpty && body.length === 0) return {}
  try {
    const value: unknown = JSON.parse(body.toString('utf8'))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('JSON object required')
    return value as Record<string, unknown>
  } catch (error) {
    if (error instanceof RangeError) throw error
    throw new SyntaxError('invalid JSON body')
  }
}

export function safeRunID(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  try {
    // Legacy runs use `${taskID}:attempt:1`. URL.pathname leaves encoded
    // separators intact, so validate the decoded identifier before forwarding.
    const decoded = decodeURIComponent(value)
    return /^[A-Za-z0-9._:-]{1,160}$/u.test(decoded) ? decoded : undefined
  } catch {
    return undefined
  }
}

export function isRealmAdmin(identity: RequestIdentity): boolean {
  return identity.roles.some(role => role === 'platform_admin' || role === 'realm_admin' || role === 'admin')
}

export function isPlatformAdmin(identity: RequestIdentity): boolean {
  return identity.roles.includes('platform_admin')
}

export function requireClusterReady(config: Config, res: ServerResponse): boolean {
  if (config.deploymentMode === 'cluster' && config.clusterStatus.toLowerCase() === 'ready') return true
  writeJson(res, 403, { error: 'CLUSTER_ONLY', message: '该功能仅在就绪的集群模式可用' })
  return false
}

export const writeUpstream = (res: ServerResponse, result: UpstreamResult) => writeUpstreamResult(res, result, writeJson)
