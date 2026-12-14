import type { IncomingMessage } from 'node:http'

/** Check the external authority before the auth proxy replaces Host and Origin.
 * Native clients without browser metadata must explicitly mark their requests. */
export function trustedWrite(req: Pick<IncomingMessage, 'method' | 'headers'>, pathname: string, publicBase?: string, secure = false): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method ?? '')) return true
  const headers = req.headers
  const site = headers['sec-fetch-site']
  if (site !== undefined && site !== 'same-origin') return false
  const logout = pathname === '/auth/logout'
  if (headers.origin === undefined) {
    if (site !== undefined || headers[logout ? 'x-lumo-auth-request' : 'x-lumo-api-request'] !== '1') return false
  } else {
    try {
      if (!publicBase && (!headers.host || /[\\/?#@\s,]/u.test(headers.host))) return false
      const base = new URL(publicBase || `${secure ? 'https' : 'http'}://${headers.host}`)
      if (!['http:', 'https:'].includes(base.protocol) || headers.origin !== base.origin) return false
    } catch { return false }
  }
  if (logout) return true
  const media = headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  if (!media) return !headers['transfer-encoding'] && (!headers['content-length'] || headers['content-length'] === '0')
  if (media === 'application/json') return true
  if (req.method === 'PUT' && /^\/lumo\/api\/knowledge\/library\/files\/[^/]+\/editor$/u.test(pathname)) {
    return media === 'application/octet-stream' && Boolean(headers['x-lumo-editor-identity'])
  }
  return req.method === 'POST' && Boolean(headers['x-lumo-file-name']) &&
    (pathname === '/lumo/api/knowledge/library/files' || /^\/lumo\/api\/(?:connected-servers\/[a-f0-9]{64}\/api\/)?tasks\/[^/]+\/runs\/[^/]+\/artifacts$/u.test(pathname))
}
