import { trustedWrite } from '../../user-auth/src/write-origin.ts'
import { addressAllowed, connectionScope } from './connection-network.ts'
import type { ApiRequest } from './http-runtime.ts'

export function ownerRequest({ config, identity, req, pathname }: ApiRequest): boolean {
  if (config.deploymentMode !== 'local' || identity.realm !== config.realm || identity.userId !== config.userId) return false
  if (!req.socket?.remoteAddress || !addressAllowed(req.socket.remoteAddress, 'loopback')) return false
  const { host, origin, 'sec-fetch-site': site } = req.headers
  if (!host || /[\\/?#@\s,]/u.test(host) || (site && site !== 'same-origin')) return false
  const secure = 'encrypted' in req.socket && req.socket.encrypted === true
  try {
    const local = new URL((secure ? 'https://' : 'http://') + host)
    return connectionScope(local) === 'loopback' && (!origin || origin === local.origin) && trustedWrite(req, pathname, undefined, secure)
  } catch { return false }
}
