import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { expect, it } from 'vitest'
import { handleWorkbenchAsset, WORKBENCH_ASSET_PREFIX } from '../src/workbench-assets.ts'

it('serves only the current offline build and never exposes maps, manifests or an arbitrary path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-asset-'))
  const body = 'export default {}'
  const name = 'document-' + createHash('sha256').update(body).digest('hex').slice(0, 24) + '.mjs'
  const previous = 'stale-' + '0'.repeat(24) + '.mjs'
  const send = async (path: string, method = 'GET') => {
    let status = 0, text = '', headers: Record<string, string> = {}
    const response = Object.assign(new Writable({ write(chunk, _, done) { text += String(chunk); done() } }), {
      writeHead(code: number, values: Record<string, string>) { status = code; headers = values },
    })
    const handled = await handleWorkbenchAsset({ method, url: path } as IncomingMessage, response as unknown as ServerResponse, dir)
    return { status, headers, text, handled }
  }
  try {
    await writeFile(join(dir, name), body)
    await writeFile(join(dir, previous), body)
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ files: [name] }))
    const path = WORKBENCH_ASSET_PREFIX + name
    expect(await send(path)).toMatchObject({ status: 200, text: body, headers: {
      'Content-Type': 'text/javascript; charset=utf-8', 'Content-Length': body.length,
      'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff',
    } })
    expect(await send(path, 'HEAD')).toMatchObject({ status: 200, text: '' })
    expect(await send(path, 'POST')).toMatchObject({ status: 404, text: '' })
    for (const invalid of [previous, name + '.map', 'manifest.json', '..%2f' + name, 'x/' + name, '']) {
      expect(await send(WORKBENCH_ASSET_PREFIX + invalid)).toMatchObject({ status: 404, text: '' })
    }
    expect(await send('/lumo/api/knowledge/query')).toMatchObject({ handled: false })
    await writeFile(join(dir, 'manifest.json'), '{')
    expect(await send(path)).toMatchObject({ status: 404, text: '' })
  } finally { await rm(dir, { recursive: true, force: true }) }
})
