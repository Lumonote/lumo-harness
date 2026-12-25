import { afterEach, expect, it, vi } from 'vitest'
import { rm } from 'node:fs/promises'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { handleCreativeLifecycleRoute } from '../src/creative-lifecycle-routes.ts'
import { creativeFixture, creativeIdentity as identity } from './fixtures/creative-lifecycle.ts'
const roots: string[] = []
afterEach(async () => { vi.unstubAllGlobals(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
async function fixture() {
  const f = await creativeFixture(); roots.push(f.cwd)
  let revoked = false
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ owner: { session_ref: f.input.sessionId, realm: identity.realm, owner_user_id: revoked ? 'other' : identity.userId, project_id: identity.projectId, state: 'active', node_id: 'node', parent_session_ref: '', created_at: '2026-12-08' } })))
  const request = async (method: string, path = '', body?: unknown, who = identity) => {
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]), { method, url: `/lumo/api/creative-history${path}` }) as IncomingMessage
    let status = 0, data: string | Buffer = '', headers: Record<string, string> = {}
    await handleCreativeLifecycleRoute(req, { writeHead(code: number, values: Record<string, string>) { status = code; headers = values }, end(value: string | Buffer) { data = value } } as ServerResponse,
      who, { deploymentMode: 'cluster', sessionControlUrl: 'http://owners', controlPlaneToken: 'service' }, f.service)
    return { status, data, headers, json: () => JSON.parse(String(data)) }
  }
  return { ...f, request, revoke: () => { revoked = true } }
}
it('persists server-owned identity and supports non-live session resume', async () => {
  const f = await fixture()
  expect((await f.request('POST', '', f.input)).status).toBe(201)
  const response = await f.request('GET', `/${f.input.id}/resume`)
  expect(response.status).toBe(200); expect(response.json()).toEqual({ sessionId: f.input.sessionId, workspacePath: f.cwd, creationId: f.input.id })
  expect((await f.request('GET')).json().records[0]).toMatchObject({ state: 'preparing', userId: identity.userId, versions: [] })
})
it.each([{ state: 'completed' }, { userId: 'forged' }, { versions: [{ digest: 'fake' }] }])('rejects browser-supplied authority fields: %o', async patch => {
  const f = await fixture(); expect((await f.request('POST', '', { ...f.input, ...patch })).status).toBe(400)
  expect(await f.service.list(identity)).toEqual([])
})
it('rejects malformed input and client attempts to set completion', async () => {
  const f = await fixture(); expect((await f.request('POST', '', '{broken')).status).toBe(400)
  await f.request('POST', '', f.input)
  expect((await f.request('POST', `/${f.input.id}/reconcile`, { state: 'completed' })).status).toBe(400)
  expect((await f.request('POST', `/${f.input.id}/reconcile`, {})).json().record.state).toBe('preparing')
})
it('checks live ownership on history, content and resume without leaking another identity', async () => {
  const f = await fixture(); await f.request('POST', '', f.input)
  expect((await f.request('GET', `/${f.input.id}`, undefined, { ...identity, userId: 'other' })).status).toBe(404)
  f.revoke()
  expect((await f.request('GET')).json()).toEqual({ records: [] })
  for (const suffix of ['', '/resume', '/content?version=1&file=0']) expect((await f.request('GET', `/${f.input.id}${suffix}`)).status).toBe(403)
})
it('downloads a server-captured version with safe headers and rejects invalid versions', async () => {
  const f = await fixture(); await f.request('POST', '', f.input); await f.files(); f.startTurn(); f.endTurn()
  expect((await f.request('POST', `/${f.input.id}/reconcile`, {})).json().record.state).toBe('completed')
  const file = await f.request('GET', `/${f.input.id}/content?version=1&file=1`)
  expect(file.status).toBe(200); expect(String(file.data)).toBe('preview.html: first')
  expect(file.headers['content-disposition']).toContain('attachment;'); expect(file.headers['content-type']).toBe('application/octet-stream')
  expect((await f.request('GET', `/${f.input.id}/content?version=0&file=1`)).status).toBe(400)
  expect((await f.request('GET', `/${f.input.id}/content?version=999&file=1`)).status).toBe(404)
})
