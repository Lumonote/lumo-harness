import { readBody, requireClusterReady, upstream, writeJson, writeUpstream, type ApiRequest } from './http-runtime.ts'
import { safeID } from './knowledge-inputs.ts'

/** A pre-draft gateway would activate every PUT and ignore the version on
 * /enable. Send writes only to the versioned workflow, even for older clients. */
export async function handleConnectorAdmin({ config, identity, req, res, pathname }: ApiRequest): Promise<boolean> {
  const route = pathname.match(/^\/lumo\/api\/connectors\/([^/]+)(?:\/(draft|validate|enable|enable-reviewed))?$/u)
  if (!route) return false
  const action = route[2] ?? 'draft'
  const method = action === 'draft' ? 'PUT' : 'POST'
  if (req.method !== method) return false
  const target = action === 'enable' ? 'enable-reviewed' : action
  const standaloneReview = target === 'enable-reviewed' && config.deploymentMode === 'standalone'
  if (!standaloneReview && !requireClusterReady(config, res)) return true
  const id = safeID(route[1])
  if (!id || id === '.' || id === '..' || req.url?.includes('?')) {
    writeJson(res, 400, { error: 'invalid connector request' })
    return true
  }
  let body: Buffer
  try {
    body = await readBody(req, target === 'enable-reviewed' ? 1024 : 1 << 20)
  } catch {
    writeJson(res, 413, { error: 'invalid request body' })
    return true
  }
  if (target === 'enable-reviewed') {
    let input
    try { input = JSON.parse(body.toString('utf8')) } catch { /* Missing or malformed review. */ }
    if (!input || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1 || Object.keys(input).length !== 1) {
      writeJson(res, 400, { error: '请先读取并核对要启用的连接器版本。' })
      return true
    }
  }
  writeUpstream(res, await upstream(config, identity, 'connector', `/connectors/${encodeURIComponent(id)}/${target}`, req, method, body, 'application/json'))
  return true
}
