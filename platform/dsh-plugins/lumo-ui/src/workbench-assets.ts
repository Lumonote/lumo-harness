import { readFile, open } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'

export const WORKBENCH_ASSET_PREFIX = '/lumo/api/ui-assets/'
const shipped = join(import.meta.dirname, '../lib/ui-assets')
const namePattern = /^[a-z0-9-]{1,90}-[a-f0-9]{24}\.mjs$/u

/** Only the current local build can supply code. Never publish source maps. */
export async function handleWorkbenchAsset(req: IncomingMessage, res: ServerResponse, directory = shipped): Promise<boolean> {
  const pathname = new URL(req.url ?? '/', 'http://lumo.local').pathname
  if (!pathname.startsWith(WORKBENCH_ASSET_PREFIX)) return false
  const name = pathname.slice(WORKBENCH_ASSET_PREFIX.length)
  const missing = () => { res.writeHead(404, { 'Cache-Control': 'no-store' }); res.end(); return true }
  if (!namePattern.test(name) || (req.method !== 'GET' && req.method !== 'HEAD')) return missing()
  try {
    const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
    if (!Array.isArray(manifest.files) || !manifest.files.includes(name)) return missing()
    const file = await open(join(directory, name), 'r')
    try {
      const { size } = await file.stat()
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8', 'Content-Length': size,
        'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=31536000, immutable',
        'Cross-Origin-Resource-Policy': 'same-origin',
      })
      if (req.method === 'HEAD') res.end()
      else await pipeline(file.createReadStream(), res)
    } finally { await file.close() }
  } catch {
    if (!res.headersSent) return missing()
    res.destroy()
  }
  return true
}
