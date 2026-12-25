import { expect, it, vi } from 'vitest'
import { createSeamHost } from '../src/server.ts'
import { seamRequestHeaders } from '../../seam-proxy/src/client.ts'

const current = 'a'.repeat(32), previous = 'b'.repeat(32)
const headers = (secret: string, kid?: string) => seamRequestHeaders({ realm: 'r', roles: ['reader'],
  identityAssertionSecret: secret, identityAssertionKid: kid })

it('serves minimal health and requires valid credentials before resolving any providers', async () => {
  const resolveKnowledge = vi.fn(() => ({} as never))
  const server = createSeamHost({ host: 'localhost', port: 0, maxBodyBytes: 1024, tokens: new Map(), logger: { info() {}, warn() {}, error() {} },
    identityAssertionSecret: current, identityAssertionKid: 'new', identityAssertionPrevious: { secret: previous, kid: 'old' },
    resolveKnowledge, resolveGraph: () => undefined })
  const get = (url: string, headers = {}) => new Promise<{status: number; body: unknown}>(resolve => {
    let status = 0
    server.emit('request', { method: 'GET', url, headers }, {
      writeHead: (code: number) => { status = code }, end: (body: string) => resolve({ status, body: JSON.parse(body) }),
    })
  })
  expect(await get('/healthz')).toEqual({ status: 200, body: { ok: true } })
  for (const invalid of [{}, headers(current, 'old'), headers(previous, 'new'), headers(current, 'unknown'), headers('c'.repeat(32))]) {
    expect(await get('/seams', invalid)).toMatchObject({ status: 403, body: { code: 'forbidden' } })
  }
  expect(resolveKnowledge).not.toHaveBeenCalled()
  for (const valid of [headers(current, 'new'), headers(previous, 'old'), headers(previous), headers(current)]) {
    expect(await get('/seams', valid)).toMatchObject({ status: 200, body: { seams: ['knowledge'] } })
  }
  expect(resolveKnowledge).toHaveBeenCalledTimes(4)
})
