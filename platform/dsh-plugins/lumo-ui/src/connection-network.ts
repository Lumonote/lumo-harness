import { lookup } from 'node:dns'
import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'
import { Agent } from 'undici'

export type NetworkScope = 'loopback' | 'public' | 'private'

export function addressAllowed(address: string, scope: NetworkScope): boolean {
  if (!isIP(address) || address.includes('%')) return false
  const range = ipaddr.process(address).range()
  if (scope === 'loopback') return range === 'loopback'
  return range === 'unicast' || (scope === 'private' && (range === 'private' || range === 'uniqueLocal'))
}

// Explicit local tunnels are separate from external servers. Never let an
// external hostname resolve to loopback, even if the origin is allowlisted.
export function connectionScope(url: URL, allowed = process.env.LUMO_PRIVATE_SERVER_ORIGINS ?? ''): NetworkScope | null {
  const host = url.hostname.replace(/^\[|\]$/gu, '')
  if (host === 'localhost' || host === '::1' || /^127\./u.test(host) && isIP(host) === 4) return 'loopback'
  const scope = allowed.split(',').some(item => item.trim() === url.origin) ? 'private' : 'public'
  return !isIP(host) || addressAllowed(host, scope) ? scope : null
}

// Validate the actual DNS answers used by the socket, including dual-stack
// attempts. A separate preflight lookup followed by ordinary fetch can rebind.
function dispatcher(scope: NetworkScope) {
  return new Agent({ connections: 4, connect: {
    lookup(hostname, options, callback) {
      lookup(hostname, { ...options, all: true }, (error, answers) => {
        if (error) return callback(error, '', 0)
        if (!answers.length || answers.some(answer => !addressAllowed(answer.address, scope))) {
          return callback(new Error('服务器解析到未获准的网络地址'), '', 0)
        }
        if (options.all) callback(null, answers)
        else callback(null, answers[0]!.address, answers[0]!.family)
      })
    },
  } })
}

const pools = new Map<NetworkScope, Agent>()
export function connectionDispatcher(scope: NetworkScope): Agent {
  let pool = pools.get(scope)
  if (!pool) { pool = dispatcher(scope); pools.set(scope, pool) }
  return pool
}
