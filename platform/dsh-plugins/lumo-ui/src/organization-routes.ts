import { safeID } from './knowledge-inputs.ts'
import { upstream, writeJson, readBody, safeRunID, isRealmAdmin, requireClusterReady, writeUpstream, type ApiRequest } from './http-runtime.ts'

export async function handleOrganizationRoutes(
  { config, identity, req, res, pathname }: ApiRequest,
): Promise<boolean> {
  if (pathname === '/lumo/api/desktop-handoffs') {
    if (!requireClusterReady(config, res)) return true
    if (req.method !== 'POST') { writeJson(res, 405, { error: 'method_not_allowed' }); return true }
    if (req.url?.includes('?')) { writeJson(res, 400, { error: 'invalid_query' }); return true }
    let body: Buffer
    try { body = await readBody(req, 128 * 1024) }
    catch { writeJson(res, 413, { error: 'handoff_too_large' }); return true }
    writeUpstream(res, await upstream(config, identity, 'governance', '/v1/desktop-handoffs', req, 'POST', body, 'application/json'))
    return true
  }

  if (pathname === '/lumo/api/users' && (req.method === 'GET' || req.method === 'POST')) {
    if (req.method === 'GET') {
      const incoming = new URL(req.url ?? '/', 'http://lumo.local').searchParams
      const params = new URLSearchParams()
      for (const key of ['q', 'status', 'department_id', 'limit', 'offset']) {
        for (const value of incoming.getAll(key)) params.append(key, value)
      }
      writeUpstream(res, await upstream(config, identity, 'governance', `/v1/users?${params}`, req)); return true
    }
    if (!requireClusterReady(config, res)) return true
    try { writeUpstream(res, await upstream(config, identity, 'governance', '/v1/users', req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const userSecurity = pathname.match(/^\/lumo\/api\/users\/([^/]+)\/(security|sessions|security-events)(?:\/([^/]+))?$/u)
  if (userSecurity !== null) {
    if (!requireClusterReady(config, res)) return true
    if (!isRealmAdmin(identity)) { writeJson(res, 403, { error: 'organization administrator required' }); return true }
    const userID = safeID(userSecurity[1])
    const resource = userSecurity[2]
    const sessionID = userSecurity[3] === undefined ? undefined : safeRunID(userSecurity[3])
    if (userID === undefined || (userSecurity[3] !== undefined && sessionID === undefined)) { writeJson(res, 400, { error: 'invalid user or session id' }); return true }
    const path = `/v1/users/${encodeURIComponent(userID)}/${resource}${sessionID === undefined ? '' : `/${encodeURIComponent(sessionID)}`}`
    if (req.method === 'GET' && sessionID === undefined) {
      const params = new URLSearchParams()
      const incoming = new URL(req.url ?? '/', 'http://lumo.local').searchParams
      if (resource !== 'security') for (const key of ['limit', 'offset']) for (const value of incoming.getAll(key)) params.append(key, value)
      writeUpstream(res, await upstream(config, identity, 'governance', `${path}${params.size ? `?${params}` : ''}`, req)); return true
    }
    if (req.method === 'DELETE' && resource === 'sessions') {
      try { writeUpstream(res, await upstream(config, identity, 'governance', path, req, 'DELETE', await readBody(req))) }
      catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
    writeJson(res, 405, { error: 'method not allowed' }); return true
  }

  const userAccess = pathname.match(/^\/lumo\/api\/users\/([^/]+)\/(access|credentials|oidc)$/u)
  if (userAccess !== null) {
    if (!requireClusterReady(config, res)) return true
    const userID = safeID(userAccess[1])
    if (userID === undefined) { writeJson(res, 400, { error: 'invalid user id' }); return true }
    const path = `/v1/users/${encodeURIComponent(userID)}/${userAccess[2]}`
    if (req.method === 'GET' && userAccess[2] === 'access') { writeUpstream(res, await upstream(config, identity, 'governance', path, req)); return true }
    if (req.method === 'DELETE' && userAccess[2] === 'oidc') { writeUpstream(res, await upstream(config, identity, 'governance', path, req, 'DELETE')); return true }
    if (req.method === 'PUT' && (userAccess[2] === 'credentials' || userAccess[2] === 'oidc')) {
      try { writeUpstream(res, await upstream(config, identity, 'governance', path, req, 'PUT', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
    writeJson(res, 405, { error: 'method not allowed' }); return true
  }

  const userResource = pathname.match(/^\/lumo\/api\/users\/([^/]+)$/u)
  if (req.method === 'PUT' && userResource !== null) {
    const userID = safeID(userResource[1])
    if (userID === undefined) { writeJson(res, 400, { error: 'invalid user id' }); return true }
    try { writeUpstream(res, await upstream(config, identity, 'governance', `/v1/users/${encodeURIComponent(userID)}`, req, 'PUT', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const recoveryRoute = pathname.match(/^\/lumo\/api\/recovery-requests(?:\/([^/]+)(?:\/(approve|revoke|execute|receipt))?)?$/u)
  if (recoveryRoute !== null) {
    if (!requireClusterReady(config, res)) return true
    const id = recoveryRoute[1] === undefined ? undefined : safeID(recoveryRoute[1])
    if (recoveryRoute[1] !== undefined && id === undefined) { writeJson(res, 400, { error: 'invalid recovery request id' }); return true }
    const action = recoveryRoute[2]
    const path = `/v1/recovery-requests${id === undefined ? '' : `/${encodeURIComponent(id)}`}${action === undefined ? '' : `/${action}`}`
    if (req.method === 'GET' && action === undefined) { writeUpstream(res, await upstream(config, identity, 'governance', path, req)); return true }
    if (req.method === 'POST' && (id === undefined || action !== undefined)) {
      try { writeUpstream(res, await upstream(config, identity, 'governance', path, req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
    writeJson(res, 405, { error: 'method not allowed' }); return true
  }

  if (pathname === '/lumo/api/storage/quota' && (req.method === 'GET' || req.method === 'PUT')) {
    if (!requireClusterReady(config, res)) return true
    const suffix = new URL(req.url ?? '/', 'http://lumo.local').search
    if (req.method === 'GET') { writeUpstream(res, await upstream(config, identity, 'governance', `/v1/storage/quota${suffix}`, req)); return true }
    try { writeUpstream(res, await upstream(config, identity, 'governance', `/v1/storage/quota${suffix}`, req, 'PUT', await readBody(req))) } catch { writeJson(res, 400, { error: '存储配额请求无效' }) }
    return true
  }

  if (pathname === '/lumo/api/permission-actions') {
    if (!requireClusterReady(config, res)) return true
    if (req.method !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return true }
    writeUpstream(res, await upstream(config, identity, 'governance', '/v1/permission-actions', req)); return true
  }

  const rolePolicy = pathname.match(/^\/lumo\/api\/roles\/([^/]+)\/(permissions|parent)$/u)
  if (rolePolicy !== null) {
    if (!requireClusterReady(config, res)) return true
    const id = safeID(rolePolicy[1])
    if (id === undefined) { writeJson(res, 400, { error: 'invalid role id' }); return true }
    const path = `/v1/roles/${encodeURIComponent(id)}/${rolePolicy[2]}`
    if (req.method === 'GET' && rolePolicy[2] === 'permissions') { writeUpstream(res, await upstream(config, identity, 'governance', path, req)); return true }
    if (req.method === 'PUT' || (req.method === 'DELETE' && rolePolicy[2] === 'permissions')) {
      try { writeUpstream(res, await upstream(config, identity, 'governance', path, req, req.method, await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
    writeJson(res, 405, { error: 'method not allowed' }); return true
  }

  if (pathname === '/lumo/api/roles' && (req.method === 'GET' || req.method === 'POST')) {
    if (req.method === 'GET') { writeUpstream(res, await upstream(config, identity, 'governance', '/v1/roles', req)); return true }
    try { writeUpstream(res, await upstream(config, identity, 'governance', '/v1/roles', req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  if (pathname === '/lumo/api/departments' && (req.method === 'GET' || req.method === 'POST')) {
    if (req.method === 'GET') { writeUpstream(res, await upstream(config, identity, 'governance', '/v1/departments/tree', req)); return true }
    try { writeUpstream(res, await upstream(config, identity, 'governance', '/v1/departments', req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const organizationResource = pathname.match(/^\/lumo\/api\/(departments|roles)\/([^/]+)$/u)
  if (req.method === 'PUT' && organizationResource !== null) {
    if (!requireClusterReady(config, res)) return true
    const id = safeID(organizationResource[2])
    if (id === undefined) { writeJson(res, 400, { error: 'invalid organization id' }); return true }
    try { writeUpstream(res, await upstream(config, identity, 'governance', `/v1/${organizationResource[1]}/${encodeURIComponent(id)}`, req, 'PUT', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const desktopDevice = pathname.match(/^\/lumo\/api\/desktop-nodes\/([^/]+)\/device(?:\/(policy|enrollment|commands))?$/u)
  if (desktopDevice !== null) {
    if (!requireClusterReady(config, res)) return true
    const nodeID = safeID(desktopDevice[1])
    if (nodeID === undefined) { writeJson(res, 400, { error: 'invalid node id' }); return true }
    const resource = desktopDevice[2]
    const path = `/v1/desktop-nodes/${encodeURIComponent(nodeID)}/device${resource ? `/${resource}` : ''}`
    if (req.method === 'GET' && (resource === undefined || resource === 'commands')) {
      writeUpstream(res, await upstream(config, identity, 'governance', path, req)); return true
    }
    if (req.method === 'POST' && resource === 'enrollment') {
      writeUpstream(res, await upstream(config, identity, 'governance', path, req, 'POST')); return true
    }
    if ((req.method === 'PUT' && resource === 'policy') || (req.method === 'POST' && resource === 'commands')) {
      try { writeUpstream(res, await upstream(config, identity, 'governance', path, req, req.method, await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
    writeJson(res, 405, { error: 'method not allowed' }); return true
  }

  const desktopNodes = pathname.match(/^\/lumo\/api\/desktop-nodes(?:\/([^/]+)\/state)?$/u)
  if (desktopNodes !== null) {
    if (!requireClusterReady(config, res)) return true
    const nodeID = desktopNodes[1] === undefined ? undefined : safeID(desktopNodes[1])
    if (desktopNodes[1] !== undefined && nodeID === undefined) { writeJson(res, 400, { error: 'invalid node id' }); return true }
    const path = `/v1/desktop-nodes${nodeID ? `/${encodeURIComponent(nodeID)}/state` : ''}`
    if (req.method === 'GET' && !nodeID) { writeUpstream(res, await upstream(config, identity, 'governance', path, req)); return true }
    if ((req.method === 'POST' && !nodeID) || (req.method === 'PUT' && nodeID)) {
      try { writeUpstream(res, await upstream(config, identity, 'governance', path, req, req.method, await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return true
    }
    writeJson(res, 405, { error: 'method not allowed' }); return true
  }

  const userRole = pathname.match(/^\/lumo\/api\/users\/([^/]+)\/roles\/([^/]+)$/u)
  if ((req.method === 'PUT' || req.method === 'DELETE') && userRole !== null) {
    if (req.method === 'DELETE' && !requireClusterReady(config, res)) return true
    const userID = safeID(userRole[1]); const roleID = safeID(userRole[2])
    if (userID === undefined || roleID === undefined) { writeJson(res, 400, { error: 'invalid user or role id' }); return true }
    if (req.method === 'DELETE') { writeUpstream(res, await upstream(config, identity, 'governance', `/v1/users/${encodeURIComponent(userID)}/roles/${encodeURIComponent(roleID)}`, req, 'DELETE')); return true }
    try { writeUpstream(res, await upstream(config, identity, 'governance', `/v1/users/${encodeURIComponent(userID)}/roles/${encodeURIComponent(roleID)}`, req, 'PUT', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }

  const userTags = pathname.match(/^\/lumo\/api\/users\/([^/]+)\/tags$/u)
  if (userTags !== null && (req.method === 'GET' || req.method === 'PUT')) {
    const userID = safeID(userTags[1])
    if (userID === undefined) { writeJson(res, 400, { error: 'invalid user id' }); return true }
    if (req.method === 'GET') { writeUpstream(res, await upstream(config, identity, 'governance', `/v1/users/${encodeURIComponent(userID)}/tags`, req)); return true }
    try { writeUpstream(res, await upstream(config, identity, 'governance', `/v1/users/${encodeURIComponent(userID)}/tags`, req, 'PUT', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return true
  }
  return false
}
