import { isIP } from 'node:net'

export interface SeamDiscovery {
  baseUrl: string
  serviceName: string
  groupName: string
  clusterId: string
}

/** The dedicated service advertises the seam port, not the child execution port. */
export function watchSeamEndpoints(config: SeamDiscovery, realm: string, protocol: 'http:' | 'https:',
  update: (endpoints: string[]) => void, warn: (reason: string) => void): () => void {
  const url = new URL(`${config.baseUrl.replace(/\/+$/, '')}/nacos/v1/ns/instance/list`)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search || !config.serviceName) {
    throw new Error('seam-proxy: invalid Nacos configuration')
  }
  url.search = new URLSearchParams({ serviceName: config.serviceName, groupName: config.groupName, healthyOnly: 'true' }).toString()
  const shutdown = new AbortController()
  let pending = false
  const refresh = async () => {
    if (pending || shutdown.signal.aborted) return
    pending = true
    try {
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(4_000)]) })
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`Nacos HTTP ${response.status}`)
      }
      const { hosts } = await response.json() as { hosts?: unknown[] }
      if (!Array.isArray(hosts)) throw new Error('Nacos response missing hosts')
      const endpoints = new Set<string>()
      for (const item of hosts) {
        const { enabled, healthy, metadata, ip, port } = item as {
          enabled?: boolean; healthy?: boolean; metadata?: Record<string, string>; ip?: string; port?: number
        }
        if (enabled === false || healthy !== true || metadata?.realm !== realm || metadata.cluster_id !== config.clusterId) continue
        if (typeof ip !== 'string' || (!isIP(ip) && !/^[a-z0-9.-]+$/iu.test(ip)) || ip.includes('%') || !port || !Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error('Nacos returned an invalid seam endpoint')
        }
        endpoints.add(`${protocol}//${isIP(ip) === 6 ? `[${ip}]` : ip}:${port}`)
      }
      // A successful empty snapshot withdraws all instances. A transport or
      // parse error preserves the previous snapshot until the next refresh.
      if (!shutdown.signal.aborted) update([...endpoints].sort())
    } catch (error) {
      if (!shutdown.signal.aborted) warn(error instanceof Error ? error.message : 'Nacos refresh failed')
    } finally { pending = false }
  }
  const timer = setInterval(refresh, 5_000)
  timer.unref()
  void refresh()
  return () => { clearInterval(timer); shutdown.abort() }
}
