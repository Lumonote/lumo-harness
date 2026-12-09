import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

/** This is a service boundary. Browser callers must use their authenticated
 * gateway, which supplies the fixed identity; never expose the service token. */
export function automationManagementHandler(options: {
  token: string; realm: string; userId: string; projectId: string
  list(): Promise<unknown>; get(id: string): Promise<unknown>; manage(id: string, value: unknown): Promise<unknown>
}) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const write = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)) }
    const expected = Buffer.from(`Bearer ${options.token}`), actual = Buffer.from(String(req.headers.authorization ?? ''))
    if (!options.token || expected.length !== actual.length || !timingSafeEqual(expected, actual)) return write(401, { error: 'service authentication required' })
    if (req.headers['x-lumo-realm'] !== options.realm || req.headers['x-lumo-user'] !== options.userId || req.headers['x-lumo-project'] !== options.projectId) return write(403, { error: 'automation identity mismatch' })
    try {
      const prefix = '/lumo/runtime/automation-bindings', path = new URL(req.url ?? '/', 'http://lumo.local').pathname
      if (path === prefix && req.method === 'GET') return write(200, await options.list())
      if (!path.startsWith(prefix + '/')) return write(404, { error: 'not found' })
      const id = decodeURIComponent(path.slice(prefix.length + 1))
      if (!/^[A-Za-z0-9._:@/-]{1,200}$/u.test(id)) return write(400, { error: 'invalid binding identity' })
      if (req.method === 'GET') return write(200, await options.get(id))
      if (req.method !== 'POST') return write(405, { error: 'method not allowed' })
      const chunks: Buffer[] = []; let bytes = 0
      for await (const chunk of req) { bytes += Buffer.byteLength(chunk); if (bytes > 16_000) return write(413, { error: 'payload too large' }); chunks.push(Buffer.from(chunk)) }
      return write(200, await options.manage(id, JSON.parse(Buffer.concat(chunks).toString('utf8'))))
    } catch (error) { return write(409, { error: error instanceof Error ? error.message : 'automation management refused' }) }
  }
}
