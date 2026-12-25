import { safeID } from './knowledge-inputs.ts'
import { createHash } from 'node:crypto'
import { upstream, writeJson, readBody, readJson, requireClusterReady, writeUpstream, type ApiRequest } from './http-runtime.ts'

export interface ProjectBudgetService {
  readProjectBudget(input: { realm: string; projectId: string; actorUserId: string }): Promise<unknown>
  configureProjectBudget(input: { realm: string; projectId: string; actorUserId: string; mode: 'adjust' | 'reset'; total: number; softLimit: number; overdraft: number; expectedRevision: number; confirmReset?: boolean }): Promise<unknown>
}

export async function handleProjectRoutes(
  { config, identity, req, res, pathname }: ApiRequest,
  projectBudgets: ProjectBudgetService | undefined,
): Promise<boolean> {
  if (pathname === '/lumo/api/projects/directory') {
    if (req.method !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return true }
    const params = new URLSearchParams()
    const incoming = new URL(req.url ?? '/', 'http://lumo.local').searchParams
    for (const key of ['q', 'status', 'role', 'sort', 'limit', 'offset']) for (const value of incoming.getAll(key)) params.append(key, value)
    const result = await upstream(config, identity, 'projects', `/v1/projects/directory?${params}`, req)
    writeUpstream(res, result.ok && result.data && typeof result.data === 'object'
      ? { ...result, data: { ...result.data, portfolio_batch: true, portfolio_scope: createHash('sha256').update(JSON.stringify([config.deploymentMode, config.governanceUrl, config.projectsUrl])).digest('hex'), viewer: { realm: identity.realm, userId: identity.userId } } }
      : result)
    return true
  }

  const projectDetail = pathname.match(/^\/lumo\/api\/projects\/([^/]+)$/u)
  if (projectDetail !== null && (req.method === 'GET' || req.method === 'PATCH')) {
    const projectID = safeID(projectDetail[1])
    if (projectID === undefined) { writeJson(res, 400, { error: 'invalid project id' }); return true }
    const path = `/v1/projects/${encodeURIComponent(projectID)}`
    if (req.method === 'GET') { writeUpstream(res, await upstream(config, identity, 'projects', path, req)); return true }
    try { writeUpstream(res, await upstream(config, identity, 'projects', path, req, 'PATCH', await readBody(req))) }
    catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const dashboard = pathname.match(/^\/lumo\/api\/projects\/([^/]+)\/dashboard$/u)
  if (req.method === 'GET' && dashboard !== null) {
    const projectID = safeID(dashboard[1])
    if (projectID === undefined) { writeJson(res, 400, { error: 'invalid project id' }); return true }
    writeUpstream(res, await upstream(config, identity, 'projects', `/v1/projects/${encodeURIComponent(projectID)}/dashboard`, req)); return true
  }

  const flowVersion = pathname.match(/^\/lumo\/api\/flows\/([^/]+)\/versions\/([1-9]\d*)$/u)
  if (req.method === 'GET' && flowVersion !== null) {
    const flowID = safeID(flowVersion[1])
    if (flowID === undefined) { writeJson(res, 400, { error: 'invalid flow id' }); return true }
    writeUpstream(res, await upstream(config, identity, 'flows', `/v1/flows/${encodeURIComponent(flowID)}/versions/${flowVersion[2]}`, req)); return true
  }

  const managedProjectFlows = pathname.match(/^\/lumo\/api\/projects\/([^/]+)\/flows\/management$/u)
  if (managedProjectFlows !== null && req.method === 'GET') {
    if (!requireClusterReady(config, res)) return true
    const projectID = safeID(managedProjectFlows[1])
    if (projectID === undefined) { writeJson(res, 400, { error: 'invalid project id' }); return true }
    writeUpstream(res, await upstream(config, identity, 'flows', `/v1/projects/${encodeURIComponent(projectID)}/flows/management`, req)); return true
  }

  const flowChange = pathname.match(/^\/lumo\/api\/flows\/([^/]+)\/management\/change$/u)
  if (flowChange !== null && req.method === 'POST') {
    if (!requireClusterReady(config, res)) return true
    const flowID = safeID(flowChange[1])
    if (flowID === undefined) { writeJson(res, 400, { error: 'invalid flow id' }); return true }
    try { writeUpstream(res, await upstream(config, identity, 'flows', `/v1/flows/${encodeURIComponent(flowID)}/management/change`, req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const managedFlow = pathname.match(/^\/lumo\/api\/flows\/([^/]+)\/management$/u)
  if (managedFlow !== null) {
    if (!requireClusterReady(config, res)) return true
    const flowID = safeID(managedFlow[1])
    if (flowID === undefined) { writeJson(res, 400, { error: 'invalid flow id' }); return true }
    const path = `/v1/flows/${encodeURIComponent(flowID)}/management`
    if (req.method === 'GET') { writeUpstream(res, await upstream(config, identity, 'flows', path, req)); return true }
    if (req.method === 'PATCH') {
      try { writeUpstream(res, await upstream(config, identity, 'flows', path, req, 'PATCH', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
    writeJson(res, 405, { error: 'method not allowed' }); return true
  }

  const flow = pathname.match(/^\/lumo\/api\/flows\/([^/]+)(?:\/(submit|run|runs|review|target|deprecate|rollback|definition|preview))?$/u)
  if (flow !== null) {
    const flowID = safeID(flow[1])
    if (flowID === undefined) { writeJson(res, 400, { error: 'invalid flow id' }); return true }
    if (req.method === 'GET' && flow[2] === undefined) { writeUpstream(res, await upstream(config, identity, 'flows', `/v1/flows/${encodeURIComponent(flowID)}`, req)); return true }
    if (req.method === 'PUT' && flow[2] === 'definition') {
      try { writeUpstream(res, await upstream(config, identity, 'flows', `/v1/flows/${encodeURIComponent(flowID)}/definition`, req, 'PUT', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
    if (req.method === 'GET' && flow[2] === 'runs') { writeUpstream(res, await upstream(config, identity, 'flows', `/v1/flows/${encodeURIComponent(flowID)}/runs`, req)); return true }
    if (req.method === 'POST' && flow[2] !== undefined) {
      try { writeUpstream(res, await upstream(config, identity, 'flows', `/v1/flows/${encodeURIComponent(flowID)}/${flow[2]}`, req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
  }

  const projectFlow = pathname.match(/^\/lumo\/api\/projects\/([^/]+)\/flows$/u)
  if (req.method === 'POST' && projectFlow !== null) {
    const projectID = safeID(projectFlow[1])
    if (projectID === undefined) { writeJson(res, 400, { error: 'invalid project id' }); return true }
    try { writeUpstream(res, await upstream(config, identity, 'flows', `/v1/projects/${encodeURIComponent(projectID)}/flows`, req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const projectLifecycle = pathname.match(/^\/lumo\/api\/projects\/([^/]+)\/(archive|unarchive)$/u)
  if (req.method === 'POST' && projectLifecycle !== null) {
    const projectID = safeID(projectLifecycle[1])
    if (projectID === undefined) { writeJson(res, 400, { error: 'invalid project id' }); return true }
    writeUpstream(res, await upstream(config, identity, 'projects', `/v1/projects/${encodeURIComponent(projectID)}/${projectLifecycle[2]}`, req, 'POST')); return true
  }

  const projectMember = pathname.match(/^\/lumo\/api\/projects\/([^/]+)\/members(?:\/([^/]+))?$/u)
  if (projectMember !== null && req.method !== 'GET') {
    if (!requireClusterReady(config, res)) return true
    const projectID = safeID(projectMember[1]); const userID = projectMember[2] === undefined ? undefined : safeID(projectMember[2])
    if (projectID === undefined || (projectMember[2] !== undefined && userID === undefined)) { writeJson(res, 400, { error: 'invalid project member id' }); return true }
    const roles = new URL(req.url ?? '/', 'http://lumo.local').searchParams.getAll('expectedRole')
    if (roles.length && (!userID || roles.length !== 1 || !['owner', 'editor', 'viewer'].includes(roles[0]!))) { writeJson(res, 400, { error: 'invalid expected role' }); return true }
    const path = `/v1/projects/${encodeURIComponent(projectID)}/members${userID ? `/${encodeURIComponent(userID)}` : ''}${roles.length ? `?expectedRole=${roles[0]}` : ''}`
    if (req.method === 'DELETE' && userID) { writeUpstream(res, await upstream(config, identity, 'projects', path, req, 'DELETE')); return true }
    if ((req.method === 'POST' && !userID) || (req.method === 'PATCH' && userID)) {
      try { writeUpstream(res, await upstream(config, identity, 'projects', path, req, req.method, await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
    writeJson(res, 405, { error: 'method not allowed' }); return true
  }

  const projectBudget = pathname.match(/^\/lumo\/api\/projects\/([^/]+)\/budget$/u)
  if (projectBudget !== null) {
    if (config.deploymentMode === 'local' || projectBudgets === undefined) { writeJson(res, 501, { error: '当前运行节点未装配项目预算管理' }); return true }
    const projectId = safeID(projectBudget[1])
    if (projectId === undefined) { writeJson(res, 400, { error: 'invalid project id' }); return true }
    const actor = { realm: identity.realm, projectId, actorUserId: identity.userId }
    try {
      if (req.method === 'GET') { writeJson(res, 200, await projectBudgets.readProjectBudget(actor)); return true }
      if (req.method === 'POST') {
        if (!requireClusterReady(config, res)) return true
        const body = await readJson(req)
        if ((body.mode !== 'adjust' && body.mode !== 'reset') || ![body.total, body.softLimit, body.overdraft, body.expectedRevision].every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) { writeJson(res, 400, { error: '预算参数无效，请提交非负整数额度和读取版本' }); return true }
        writeJson(res, 200, await projectBudgets.configureProjectBudget({ ...actor, mode: body.mode, total: body.total as number, softLimit: body.softLimit as number, overdraft: body.overdraft as number, expectedRevision: body.expectedRevision as number, confirmReset: body.confirmReset === true })); return true
      }
      writeJson(res, 405, { error: 'method not allowed' })
    } catch (error) {
      const status = typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number' && [400,403,409].includes(error.status) ? error.status : error instanceof SyntaxError || error instanceof TypeError ? 400 : 503
      writeJson(res, status, { error: error instanceof Error ? error.message : '项目预算服务不可用' })
    }
    return true
  }

  const projectResource = pathname.match(/^\/lumo\/api\/projects\/([^/]+)\/(members|artifacts|spaces|automations|usage)$/u)
  if (projectResource !== null) {
    const projectID = safeID(projectResource[1])
    if (projectID === undefined) { writeJson(res, 400, { error: 'invalid project id' }); return true }
    const resource = projectResource[2]
    if (req.method === 'GET') { writeUpstream(res, await upstream(config, identity, 'projects', `/v1/projects/${encodeURIComponent(projectID)}/${resource}`, req)); return true }
    if (req.method === 'POST' && (resource === 'spaces' || resource === 'automations')) {
      if (!requireClusterReady(config, res)) return true
      try { writeUpstream(res, await upstream(config, identity, 'projects', `/v1/projects/${encodeURIComponent(projectID)}/${resource}`, req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
  }

  const automation = pathname.match(/^\/lumo\/api\/projects\/([^/]+)\/automations\/([^/]+)$/u)
  if (automation !== null) {
    const projectID = safeID(automation[1]); const automationID = safeID(automation[2])
    if (projectID === undefined || automationID === undefined) { writeJson(res, 400, { error: 'invalid project or automation id' }); return true }
    if (req.method === 'PUT' || req.method === 'PATCH') {
      if (!requireClusterReady(config, res)) return true
      try { writeUpstream(res, await upstream(config, identity, 'projects', `/v1/projects/${encodeURIComponent(projectID)}/automations/${encodeURIComponent(automationID)}`, req, req.method, await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
    if (req.method === 'DELETE') {
      if (!requireClusterReady(config, res)) return true
      const incoming = new URL(req.url ?? '/', 'http://lumo.local').searchParams
      const params = new URLSearchParams()
      for (const value of incoming.getAll('expectedRevision')) params.append('expectedRevision', value)
      writeUpstream(res, await upstream(config, identity, 'projects', `/v1/projects/${encodeURIComponent(projectID)}/automations/${encodeURIComponent(automationID)}${params.size ? `?${params}` : ''}`, req, 'DELETE'))
      return true
    }
  }

  const spaceGrants = pathname.match(/^\/lumo\/api\/projects\/([^/]+)\/spaces\/([^/]+)\/grants(?:\/([^/]+))?$/u)
  if (spaceGrants !== null) {
    if (!requireClusterReady(config, res)) return true
    const projectID = safeID(spaceGrants[1]); const spaceID = safeID(spaceGrants[2]); const userID = spaceGrants[3] === undefined ? undefined : safeID(spaceGrants[3])
    if (projectID === undefined || spaceID === undefined || (spaceGrants[3] !== undefined && userID === undefined)) { writeJson(res, 400, { error: 'invalid Space grant scope' }); return true }
    const path = `/v1/projects/${encodeURIComponent(projectID)}/spaces/${encodeURIComponent(spaceID)}/grants${userID === undefined ? '' : `/${encodeURIComponent(userID)}`}`
    if (req.method === 'GET' && userID === undefined) { writeUpstream(res, await upstream(config, identity, 'collaborator', path, req)); return true }
    if (req.method === 'PUT' && userID !== undefined) {
      try { writeUpstream(res, await upstream(config, identity, 'collaborator', path, req, 'PUT', await readBody(req))) }
      catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
    writeJson(res, 405, { error: 'method not allowed' }); return true
  }

  const spaceChange = pathname.match(/^\/lumo\/api\/projects\/([^/]+)\/spaces\/([^/]+)$/u)
  const artifactChange = pathname.match(/^\/lumo\/api\/projects\/([^/]+)\/artifacts\/([^/]+)\/([^/]+)$/u)
  if (spaceChange !== null || artifactChange !== null) {
    if (!requireClusterReady(config, res)) return true
    const match = spaceChange ?? artifactChange!
    const ids = match.slice(1).map(value => safeID(value))
    if (ids.some(value => value === undefined)) { writeJson(res, 400, { error: 'invalid resource id' }); return true }
    const allowed = spaceChange ? ['PATCH','DELETE'] : ['PUT','DELETE']
    if (!allowed.includes(req.method ?? '')) { writeJson(res, 405, { error: 'method not allowed' }); return true }
    const path = `/v1/projects/${encodeURIComponent(ids[0]!)}/${spaceChange ? 'spaces' : 'artifacts'}/${ids.slice(1).map(value => encodeURIComponent(value!)).join('/')}`
    try { writeUpstream(res, await upstream(config, identity, 'projects', path, req, req.method, await readBody(req))) }
    catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }
  return false
}
