import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { handleDiffReviewRoute } from '../src/diff-review-routes.ts'
import { Readable } from 'node:stream'
import { diffVersionDigest } from '../../session-log/src/diff-comments.ts'
import type { DiffReviewEntry } from '../../../shared/seam-contracts/diff-attribution.ts'
afterEach(() => vi.unstubAllGlobals())
const owner = { session_ref: 's1', realm: 'realm', owner_user_id: 'user', project_id: 'project', node_id: 'node', parent_session_ref: '', state: 'active', created_at: '2026-12-08' }
async function request(extra = {}, identity = { realm: 'realm', userId: 'user', projectId: 'project', roles: [] }, session = 's1') {
  let status = 0, body = ''; const query = vi.fn().mockResolvedValue([])
  await handleDiffReviewRoute({ method: 'GET', url: `/lumo/api/diff-review?session=${session}` } as IncomingMessage,
    { writeHead(code: number) { status = code }, end(value: string) { body = value } } as ServerResponse, identity,
    { deploymentMode: 'cluster', sessionControlUrl: 'http://owners', controlPlaneToken: 'service', ...extra }, { query })
  return { status, body, query }
}
describe('diff review owner boundary', () => {
  it('reads only after verified owner and project', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ owner }))))
    const r = await request(); expect(r.status).toBe(200); expect(r.query).toHaveBeenCalledWith('s1')
  })
  it.each([{ owner_user_id: 'other' }, { project_id: 'other' }, { realm: 'other' }, { state: 'failed' }])('does not read code when owner scope differs: %o', async patch => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ owner: { ...owner, ...patch } }))))
    const r = await request(); expect(r.status).toBe(403); expect(r.query).not.toHaveBeenCalled()
  })
  it('fails closed when the authority is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    const r = await request(); expect(r.status).toBe(403); expect(r.query).not.toHaveBeenCalled()
  })
  it('rejects traversal even in local mode', async () => {
    const r = await request({ deploymentMode: 'local' }, undefined, '../secret'); expect(r.status).toBe(400); expect(r.query).not.toHaveBeenCalled()
  })
})

describe('version-bound comment writes', () => {
  const row: DiffReviewEntry = { version: 1, session_id: 's1', seq: 1, time: 1, agent_id: 'a', model_id: 'm', provider_id: 'p', call_id: 'c', tool: 'edit', file: 'a.ts', source: 'file-snapshot', before: 'old', after: 'new\nline' }
  async function post(patch = {}, ownerPatch = {}) {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ owner: { ...owner, ...ownerPatch } }))))
    const input = { id: '00000000-0000-4000-8000-000000000001', entry_seq: 1, call_id: 'c', file: 'a.ts', version_digest: diffVersionDigest(row), text: 'note', side: 'after', line: 2, ...patch }
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(input))]), { method: 'POST', url: '/lumo/api/diff-review/comments?session=s1' }) as IncomingMessage
    const add = vi.fn().mockImplementation(async value => value), query = vi.fn().mockResolvedValue([row])
    let status = 0, body = ''
    await handleDiffReviewRoute(req, { writeHead(code: number) { status = code }, end(value: string) { body = value } } as ServerResponse,
      { realm: 'realm', userId: 'user', projectId: 'project', roles: [] }, { deploymentMode: 'cluster', sessionControlUrl: 'http://owners', controlPlaneToken: 'service' }, { query, comments: { list: vi.fn(), add } })
    return { status, body, add, query }
  }
  it('takes author identity from the verified request and saves exact line/version', async () => {
    const result = await post(); expect(result.status).toBe(201)
    expect(result.add).toHaveBeenCalledWith(expect.objectContaining({ realm: 'realm', author_id: 'user', line: 2, side: 'after', version_digest: diffVersionDigest(row) }))
  })
  it.each([{ version_digest: 'f'.repeat(64) }, { call_id: 'wrong' }, { entry_seq: 2 }])('rejects stale or mismatched version %o', async patch => {
    const result = await post(patch); expect(result.status).toBe(409); expect(result.add).not.toHaveBeenCalled()
  })
  it.each([{ author_id: 'forged' }, { line: 3 }, { side: 'other' }])('rejects forged author and invalid locations %o', async patch => {
    const result = await post(patch); expect(result.status).toBe(400); expect(result.add).not.toHaveBeenCalled()
  })
  it('does not query code or save comments after ownership changes', async () => {
    const result = await post({}, { owner_user_id: 'other' }); expect(result.status).toBe(403); expect(result.query).not.toHaveBeenCalled(); expect(result.add).not.toHaveBeenCalled()
  })
})
