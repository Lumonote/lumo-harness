import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { handleDiffReviewRoute } from '../src/diff-review-routes.ts'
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
