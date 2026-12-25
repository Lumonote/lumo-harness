import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'

// Kept with the exact editor dependency version. No user-controlled filesystem path.
export const DOCUMENT_ASSET_PREFIX = '/lumo/api/document-assets/2.42.1/'
export const DOCUMENT_ASSET_FILES = ['dist-M3Q5JCPD.js', 'chunk-RIYSCEFQ.js', 'node-module-shim-TTKTT66I.js', 'harfbuzz.wasm'] as const
export function documentAssetDirectory(): string {
  const shipped = fileURLToPath(new URL('./document-assets/', import.meta.url))
  return existsSync(join(shipped, 'harfbuzz.wasm')) ? shipped : join(dirname(createRequire(import.meta.url).resolve('@docx-editor.dev/core/package.json')), 'dist')
}
export function handleDocumentEditorAsset(req: IncomingMessage, res: ServerResponse): boolean {
  const path = new URL(req.url ?? '/', 'http://lumo.local').pathname
  if (!path.startsWith(DOCUMENT_ASSET_PREFIX)) return false
  const name = path.slice(DOCUMENT_ASSET_PREFIX.length)
  if (!DOCUMENT_ASSET_FILES.includes(name as typeof DOCUMENT_ASSET_FILES[number]) || !['GET', 'HEAD'].includes(req.method ?? '')) { res.writeHead(404); res.end(); return true }
  const content = readFileSync(join(documentAssetDirectory(), name))
  res.setHeader('Content-Type', name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript; charset=utf-8')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable')
  res.writeHead(200); res.end(req.method === 'HEAD' ? undefined : content)
  return true
}
