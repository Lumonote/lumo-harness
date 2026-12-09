import { afterEach, expect, it, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { handleWorktreeReviewRoute } from '../src/worktree-review-routes.ts'
afterEach(() => vi.unstubAllGlobals())
async function call(query = 'session=s', ownerUser = 'u') {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ owner: { session_ref: 's', realm: 'r', owner_user_id: ownerUser, project_id: 'p', node_id: 'n', parent_session_ref: '', state: 'active', created_at: '2026-12-08' } }))))
  const results = vi.fn().mockResolvedValue([{ digest: 'a'.repeat(64) }]); let status = 0, body = ''
  await handleWorktreeReviewRoute({ method: 'GET', url: `/lumo/api/worktree-review?${query}` } as IncomingMessage,
    { writeHead(code: number) { status = code }, end(value: string) { body = value } } as ServerResponse,
    { realm: 'r', userId: 'u', projectId: 'p', roles: [] }, { deploymentMode: 'cluster', sessionControlUrl: 'http://authority', controlPlaneToken: 'token' }, { acquire: vi.fn(), release: vi.fn(), results })
  return { status, body, results }
}
it('reads only within authoritative realm/project/session scope', async () => {
  const value = await call(); expect(value.status).toBe(200); expect(value.results).toHaveBeenCalledWith('r', 's', 'p')
  const denied = await call('session=s', 'other'); expect(denied.status).toBe(403); expect(denied.results).not.toHaveBeenCalled()
})
it('exports an unreviewed proposal for an exact digest and rejects a missing version', async () => {
  const value = await call(`session=s&digest=${'a'.repeat(64)}`); expect(value.status).toBe(200); expect(JSON.parse(value.body).review_status).toBe('unreviewed')
  expect((await call(`session=s&digest=${'f'.repeat(64)}`)).status).toBe(409)
  expect((await call('session=../s')).status).toBe(400)
})
