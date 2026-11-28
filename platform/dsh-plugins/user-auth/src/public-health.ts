import { request } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'

export const PUBLIC_HEALTH_PATH = '/lumo/healthz'
/** Only the fixed loopback health endpoint is public. No browser headers or credentials are forwarded. */
export function proxyPublicHealth(req: IncomingMessage, res: ServerResponse, upstreamPort: number): void {
  if (!['GET', 'HEAD'].includes(req.method ?? '')) { res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return }
  const finish = (status: number, value: unknown) => {
    if (res.writableEnded) return
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(value))
  }
  const upstream = request({ host: '127.0.0.1', port: upstreamPort, path: PUBLIC_HEALTH_PATH, method: 'GET', agent: false, timeout: 3000,
    headers: { accept: 'application/json' } }, response => {
    const chunks: Buffer[] = []; let size = 0
    response.on('data', chunk => {
      size += chunk.length
      if (size > 16_384) { response.destroy(); finish(503, { error: 'health_unavailable' }); return }
      chunks.push(Buffer.from(chunk))
    })
    response.on('error', () => finish(503, { error: 'health_unavailable' }))
    response.on('end', () => {
      try {
        const health = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        if (![200, 503].includes(response.statusCode ?? 0) || health['schema'] !== 1 || health['service'] !== 'lumo-server'
          || !/^[0-9A-Za-z.+-]{1,40}$/u.test(String(health['version'])) || !/^[0-9a-f]{40}$/u.test(String(health['dshSha']))
          || !['local', 'standalone', 'cluster'].includes(String(health['mode'])) || typeof health['ready'] !== 'boolean'
          || typeof health['executionReady'] !== 'boolean' || !health['dependencies'] || typeof health['dependencies'] !== 'object') throw new Error('invalid health')
        const allowed = new Set(['webServer', 'agents', 'sessions', 'agentLoop', 'tools', 'clusterConfigured', 'knowledge', 'skills', 'sessionLogQuery', 'scheduler', 'projects', 'registry'])
        const entries = Object.entries(health['dependencies'])
        if (!entries.length || entries.some(([name, value]) => !allowed.has(name) || typeof value !== 'boolean')) throw new Error('invalid dependencies')
        const dependencies = Object.fromEntries(entries)
        const ready = response.statusCode === 200 && health['ready'] && health['executionReady'] && Object.values(dependencies).every(Boolean)
        finish(ready ? 200 : 503, { schema: 1, service: 'lumo-server', version: health['version'], dshSha: health['dshSha'], mode: health['mode'], ready, executionReady: ready, dependencies })
      } catch { finish(503, { error: 'health_unavailable' }) }
    })
  })
  upstream.on('timeout', () => upstream.destroy())
  upstream.on('error', () => finish(503, { error: 'health_unavailable' }))
  res.once('close', () => upstream.destroy())
  upstream.end()
}
