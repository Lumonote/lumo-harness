import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Config } from './index.ts'
import type { RequestIdentity } from './identity.ts'
import type { UpstreamResult } from './upstream-result.ts'
import { flowRunTarget } from './flow-run-api.ts'
import { collaborationRoute } from './collaboration-api.ts'
import { handleMemorySearch } from './memory-search.ts'
import type { AuthenticatedKnowledgeQuery } from '../../../shared/seam-contracts/knowledge.ts'
import { handleTeamQualityRoutes, type TeamQualityService } from './team-quality-routes.ts'
import { isModelRoutingPolicy } from './model-routing-policy.ts'

type Service = 'llm-gateway' | 'governance' | 'flows' | 'connector'
interface Deps {
  config: Config
  identity: RequestIdentity
  authenticatedKnowledge?: AuthenticatedKnowledgeQuery | undefined
  quality?: TeamQualityService | undefined
  upstream: (config: Config, identity: RequestIdentity, service: Service, path: string, req: IncomingMessage, method?: string, body?: Buffer, contentType?: string) => Promise<UpstreamResult>
  writeJson: (res: ServerResponse, status: number, value: unknown) => void
  writeUpstream: (res: ServerResponse, result: UpstreamResult) => void
  readBody: (req: IncomingMessage, limit?: number) => Promise<Buffer>
  safeID: (value: string | undefined) => string | undefined
  safeRunID: (value: string | undefined) => string | undefined
  requireClusterReady: (config: Config, res: ServerResponse) => boolean
  isPlatformAdmin: (identity: RequestIdentity) => boolean
}

/** Explicit recovery and evidence routes share the authenticated BFF transport. */
export async function handleCapabilityProgressRoutes(req: IncomingMessage, res: ServerResponse, pathname: string, deps: Deps): Promise<boolean> {
  const { config, identity, upstream, writeJson, writeUpstream, readBody, safeID, safeRunID, requireClusterReady, isPlatformAdmin } = deps
  if (await handleTeamQualityRoutes(req, res, { identity, quality: deps.quality, writeJson, readBody })) return true
  if (pathname === '/lumo/api/identity-provider') {
    if (!requireClusterReady(config, res)) return true
    if (!identity.roles.some(role => ['platform_admin', 'realm_admin', 'admin'].includes(role))) { writeJson(res, 403, { error: 'organization administrator required' }); return true }
    if (req.method !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return true }
    writeUpstream(res, await upstream(config, identity, 'governance', '/v1/identity-provider', req)); return true
  }
  if (await handleMemorySearch(req, res, { principal: identity,
    governance: (path, method, body) => upstream(config, identity, 'governance', path, req, method, body),
    ...(deps.authenticatedKnowledge ? { knowledge: deps.authenticatedKnowledge } : {}), writeJson })) return true
  if (await collaborationRoute(req, res, { readBody, reject: (status, error) => writeJson(res, status, { error }), forward: async (path, method, body) => {
    // Only a single plan's delivery projection can do the bounded 12s CI read.
    // Give Governance time to return unverified results on connector timeout.
    const query = new URL(path, 'http://local')
    const check = method === 'GET' && query.pathname.endsWith('/plans') && query.searchParams.has('id')
      && query.searchParams.get('delivery') === '1'
    const transport = check && config.timeoutMs < 16_000 ? { ...config, timeoutMs: 16_000 } : config
    writeUpstream(res, await upstream(transport, identity, 'governance', path, req, method, body))
  } })) return true
  const modelOperations = pathname.match(/^\/lumo\/api\/model-operations\/(deployments(?:\/([^/]+))?|metering\/pending|metering\/([^/]+)\/reconcile)$/u)
  if (modelOperations) {
    // These are platform-wide deployment and billing records. A realm admin
    // must never be promoted to the gateway's global singular admin role.
    if (!isPlatformAdmin(identity)) { writeJson(res, 403, { error: '模型部署与费用核对仅对平台管理员开放' }); return true }
    if (config.deploymentMode === 'local') { writeJson(res, 501, { error: '本地单机没有平台模型管理服务' }); return true }
    const rawID = modelOperations[2] ?? modelOperations[3]
    const id = rawID === undefined ? undefined : safeID(rawID)
    if (rawID !== undefined && id === undefined) { writeJson(res, 400, { error: 'invalid model operation id' }); return true }
    const expectedMethod = modelOperations[2] !== undefined ? 'PUT' : modelOperations[3] !== undefined ? 'POST' : 'GET'
    if (req.method !== expectedMethod) { writeJson(res, 405, { error: 'method not allowed' }); return true }
    const path = modelOperations[2] !== undefined ? `/v1/deployments/${encodeURIComponent(id!)}` : modelOperations[3] !== undefined ? `/v1/metering/${encodeURIComponent(id!)}/reconcile` : `/v1/${modelOperations[1]}`
    let body: Buffer | undefined
    try {
      if (expectedMethod !== 'GET') body = await readBody(req, expectedMethod === 'POST' ? 64 << 10 : 1 << 20)
      if (expectedMethod === 'PUT' && body) {
        const deployment = JSON.parse(body.toString('utf8'))
        // Go accepts case-insensitive aliases. Validate the exact field we forward.
        if (!deployment || typeof deployment !== 'object' || Array.isArray(deployment) ||
            Object.keys(deployment).some(key => key.toLowerCase() === 'routingpolicy' && key !== 'routingPolicy') ||
            (Object.hasOwn(deployment, 'routingPolicy') && !isModelRoutingPolicy(deployment.routingPolicy))) {
          writeJson(res, 400, { error: 'invalid deployment or routing policy' }); return true
        }
      }
    } catch (error) {
      writeJson(res, error instanceof RangeError ? 413 : 400, { error: 'invalid model operation body' }); return true
    }
    writeUpstream(res, await upstream(config, identity, 'llm-gateway', path, req, expectedMethod, body))
    return true
  }


  if (pathname === '/lumo/api/projects/portfolio/summary') {
    if (!requireClusterReady(config, res)) return true
    if (req.method !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return true }
    const params = new URL(req.url ?? '/', 'http://lumo.local').searchParams
    const projects = params.getAll('project')
    const cursor = params.getAll('cursor'), known = params.getAll('known')
    if (!projects.length || projects.length > 12 || new Set(projects).size !== projects.length
      || projects.some(id => !/^[A-Za-z0-9_.:-]{1,160}$/u.test(id) || id === '.' || id === '..')
      || [...params.keys()].some(key => !['project','cursor','known'].includes(key))
      || cursor.length > 1 || cursor.some(value => !/^[A-Za-z0-9_-]{1,1024}$/u.test(value))
      || known.length > 1 || known.some(value => !/^[a-f0-9]{64}$/u.test(value))) {
      writeJson(res, 400, { error: 'invalid portfolio batch' }); return true
    }
    writeUpstream(res, await upstream(config, identity, 'governance', `/v1/workforce/portfolio?${params}`, req))
    return true
  }
  const taskQuestions = pathname.match(/^\/lumo\/api\/tasks\/([^/]+)\/questions$/u)
  if (taskQuestions || pathname === '/lumo/api/workforce/questions') {
    if (!requireClusterReady(config, res)) return true
    const task = safeID(taskQuestions?.[1])
    if (taskQuestions && !task) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    if (req.method !== 'GET' && !(task && req.method === 'POST')) { writeJson(res, 405, { error: 'method not allowed' }); return true }
    const params = new URL(req.url ?? '/', 'http://lumo.local').searchParams
    if (params.size && (req.method !== 'GET' || params.size !== 1 || !/^[A-Za-z0-9_-]{1,1024}$/u.test(params.get('cursor') ?? ''))) {
      writeJson(res, 400, { error: 'invalid question filter' }); return true
    }
    let body: Buffer | undefined
    if (req.method === 'POST') {
      try {
        const input = JSON.parse((await readBody(req, 32 << 10)).toString('utf8'))
        if (input?.realm !== identity.realm || input?.user !== identity.userId) {
          writeJson(res, 403, { error: 'question identity changed' }); return true
        }
        const allowed = ['realm','user','action','id','operation_id','run_id','attempt','expected_revision','text','target_user_id']
        if (Object.keys(input).some(key => !allowed.includes(key))
          || !['ask','answer','cancel','revoke','offer','accept','decline','withdraw','claim','consume','resume'].includes(input.action)) {
          writeJson(res, 400, { error: 'invalid question action' }); return true
        }
        // Re-encode the validated scope. Governance checks task access, actor, run and revision on every mutation.
        body = Buffer.from(JSON.stringify(input))
      } catch (error) {
        writeJson(res, error instanceof RangeError ? 413 : 400, { error: 'invalid question body' }); return true
      }
    }
    const target = task ? `/v1/tasks/${encodeURIComponent(task)}/questions` : '/v1/workforce/questions'
    writeUpstream(res, await upstream(config, identity, 'governance', target + (params.size ? `?${params}` : ''), req, req.method, body, 'application/json'))
    return true
  }
  if (pathname === '/lumo/api/workforce/inbox') {
    if (!requireClusterReady(config, res)) return true
    if (req.method === 'PUT') {
      try { writeUpstream(res, await upstream(config, identity, 'governance', '/v1/workforce/inbox', req, 'PUT', await readBody(req, 64 << 10))) }
      catch (error) { writeJson(res, error instanceof RangeError ? 413 : 400, { error: 'invalid inbox update' }) }
      return true
    }
    if (req.method !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return true }
    const params = new URLSearchParams()
    const incoming = new URL(req.url ?? '/', 'http://lumo.local').searchParams
    for (const key of ['category', 'limit', 'cursor', 'summary']) for (const value of incoming.getAll(key)) params.append(key, value)
    writeUpstream(res, await upstream(config, identity, 'governance', `/v1/workforce/inbox?${params}`, req)); return true
  }
  if (pathname === '/lumo/api/workforce/flow-inbox' || pathname === '/lumo/api/workforce/automation-inbox') {
    if (!requireClusterReady(config, res)) return true
    if (req.method !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return true }
    const incoming = new URL(req.url ?? '/', 'http://lumo.local').searchParams
    if ([...incoming.keys()].some(key => key !== 'cursor') || incoming.getAll('cursor').length > 1) { writeJson(res, 400, { error: 'invalid inbox filter' }); return true }
    writeUpstream(res, await upstream(config, identity, 'flows', `/v1/workforce/${pathname.endsWith('/automation-inbox') ? 'automation-inbox' : 'flow-inbox'}?${incoming}`, req)); return true
  }
  const inboxRead = pathname.match(/^\/lumo\/api\/workforce\/inbox\/([^/]+)\/read$/u)
  if (inboxRead !== null) {
    if (!requireClusterReady(config, res)) return true
    const taskID = safeID(inboxRead[1])
    if (taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return true }
    if (req.method !== 'PUT') { writeJson(res, 405, { error: 'method not allowed' }); return true }
    try { writeUpstream(res, await upstream(config, identity, 'governance', `/v1/workforce/inbox/${encodeURIComponent(taskID)}/read`, req, 'PUT', await readBody(req))) }
    catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const trustedDelivery = pathname.match(/^\/lumo\/api\/tasks\/([^/]+)\/runs\/([^/]+)\/trusted-delivery(?:\/(prepare|device-prepare|result|review|resolution|evidence))?$/u)
  if (trustedDelivery !== null) {
    if (!requireClusterReady(config, res)) return true
    const taskID = safeID(trustedDelivery[1]), runID = safeRunID(trustedDelivery[2]), action = trustedDelivery[3]
    if (taskID === undefined || runID === undefined) { writeJson(res, 400, { error: 'invalid task or run id' }); return true }
    const method = action === undefined || action === 'evidence' ? 'GET' : action === 'review' || action === 'resolution' ? 'POST' : 'PUT'
    if (req.method !== method) { writeJson(res, 405, { error: 'method not allowed' }); return true }
    let path = `/v1/tasks/${encodeURIComponent(taskID)}/runs/${encodeURIComponent(runID)}/trusted-delivery${action ? `/${action}` : ''}`
    if (action === 'evidence') {
      const incoming = new URL(req.url ?? '/', 'http://lumo.local').searchParams
      if ([...incoming.keys()].some(key => key !== 'cursor') || incoming.getAll('cursor').length > 1) { writeJson(res, 400, { error: 'invalid evidence filter' }); return true }
      if (incoming.size) path += `?${incoming}`
    }
    try { writeUpstream(res, await upstream(config, identity, 'governance', path, req, method, method === 'GET' ? undefined : await readBody(req), 'application/json')) }
    catch (error) { writeJson(res, error instanceof RangeError ? 413 : 400, { error: error instanceof Error ? error.message : 'invalid delivery request' }) }
    return true
  }


  const projectSchedule = pathname.match(/^\/lumo\/api\/projects\/([^/]+)\/(automations\/status|cron\/preview)$/u)
  if (projectSchedule) {
    if (!requireClusterReady(config, res)) return true
    const projectID = safeID(projectSchedule[1])
    if (projectID === undefined) { writeJson(res, 400, { error: 'invalid project id' }); return true }
    const method = projectSchedule[2] === 'cron/preview' ? 'POST' : 'GET'
    if (req.method !== method) { writeJson(res, 405, { error: 'method not allowed' }); return true }
    try { writeUpstream(res, await upstream(config, identity, 'flows', `/v1/projects/${encodeURIComponent(projectID)}/${projectSchedule[2]}`, req, method, method === 'POST' ? await readBody(req, 8192) : undefined)) }
    catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid schedule request' }) }
    return true
  }

  const flowCreation = pathname.match(/^\/lumo\/api\/projects\/([^/]+)\/(flow-templates|flows\/(?:generate|from-template))$/u)
  if (flowCreation) {
    if (!requireClusterReady(config, res)) return true
    const projectID = safeID(flowCreation[1]), expected = flowCreation[2] === 'flow-templates' ? 'GET' : 'POST'
    if (projectID === undefined) { writeJson(res, 400, { error: 'invalid project id' }); return true }
    if (req.method !== expected) { writeJson(res, 405, { error: 'method not allowed' }); return true }
    const creationConfig = flowCreation[2] === 'flows/generate' ? { ...config, timeoutMs: Math.max(config.timeoutMs, 60000) } : config
    try { writeUpstream(res, await upstream(creationConfig, identity, 'flows', `/v1/projects/${encodeURIComponent(projectID)}/${flowCreation[2]}`, req, expected, expected === 'POST' ? await readBody(req, 65536) : undefined)) }
    catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const runTarget = flowRunTarget(pathname, req.method ?? 'GET')
  if (runTarget) {
    if ('error' in runTarget) writeJson(res, runTarget.status, { error: runTarget.error })
    else {
      try { writeUpstream(res, await upstream(config, identity, 'flows', runTarget.path, req, runTarget.method, runTarget.method === 'POST' ? await readBody(req) : undefined)) }
      catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    }
    return true
  }

  if (pathname === '/lumo/api/flows/operators') {
    if (req.method !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return true }
    writeUpstream(res, await upstream(config, identity, 'flows', '/v1/operators', req)); return true
  }

  const connectorExecution = pathname.match(/^\/lumo\/api\/connector-executions(?:\/(unresolved|[a-f0-9]{40})(?:\/(query|investigate))?)?$/u)
  if (connectorExecution) {
    const id = connectorExecution[1], action = connectorExecution[2]
    const queue = id === undefined || id === 'unresolved'
    const expectedMethod = action ? 'POST' : 'GET'
    if (req.method !== expectedMethod || queue && action) { writeJson(res, 405, { error: 'method not allowed' }); return true }
    let path = queue ? '/executions' : `/executions/${id}${action ? `/${action}` : ''}`
    if (queue) {
      const incoming = new URL(req.url ?? '/', 'http://lumo.local').searchParams, query = new URLSearchParams()
      for (const key of ['cursor','limit']) for (const value of incoming.getAll(key)) query.append(key,value)
      if (query.size) path += `?${query}`
    }
    try { writeUpstream(res, await upstream(config, identity, 'connector', path, req, expectedMethod, expectedMethod === 'POST' ? await readBody(req, 8192) : undefined)) }
    catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }
  const connectorInvoke = pathname.match(/^\/lumo\/api\/connectors\/([^/]+)\/invoke$/u)
  if (req.method === 'POST' && connectorInvoke !== null) {
    const connectorID = safeID(connectorInvoke[1])
    if (connectorID === undefined) { writeJson(res, 400, { error: 'invalid connector id' }); return true }
    try { writeUpstream(res, await upstream(config, identity, 'connector', `/connectors/${encodeURIComponent(connectorID)}/invoke`, req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  return false
}
