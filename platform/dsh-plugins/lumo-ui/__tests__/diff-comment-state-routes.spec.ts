import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { DiskDiffCommentStore, diffVersionDigest } from '../../session-log/src/diff-comments.ts'
import type { DiffAnnotator, DiffComment, DiffReviewEntry } from '../../../shared/seam-contracts/diff-attribution.ts'
import { handleDiffReviewRoute } from '../src/diff-review-routes.ts'

const directories: string[] = []
afterEach(async () => { vi.unstubAllGlobals(); for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }) })
const identity = { realm: 'realm', userId: 'user', projectId: 'project', roles: [] }
const owner = { session_ref: 's1', realm: 'realm', owner_user_id: 'user', project_id: 'project', node_id: 'node', parent_session_ref: '', state: 'active', created_at: '2026-12-09' }
const config = { deploymentMode: 'cluster', sessionControlUrl: 'http://owners', controlPlaneToken: 'service' }
const entry: DiffReviewEntry = { version: 1, session_id: 's1', seq: 1, time: 1, agent_id: 'a', model_id: 'm', provider_id: 'p', call_id: 'call', tool: 'edit', file: 'code.ts', source: 'file-snapshot', before: 'before', after: 'after' }
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'lumo-review-state-')); directories.push(directory)
  const store = new DiskDiffCommentStore(directory), query = vi.fn().mockResolvedValue([entry])
  const comment: DiffComment = { id: randomUUID(), realm: identity.realm, session_id: 's1', author_id: 'user', created_at: 1, entry_seq: 1, call_id: 'call', file: 'code.ts', version_digest: diffVersionDigest(entry), text: 'review' }
  await store.add(comment)
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify({ owner }))))
  const input = { id: randomUUID(), comment_id: comment.id, version_digest: comment.version_digest, expected_revision: 0, status: 'resolved' }
  return { store, query, comment, input, annotator: { query, comments: store } }
}
async function call(annotator: DiffAnnotator, input?: unknown, url = '/lumo/api/diff-review/comments/state?session=s1', method = input ? 'POST' : 'GET') {
  const req = Object.assign(Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []), { method, url }) as IncomingMessage
  let status = 0, body = ''
  expect(await handleDiffReviewRoute(req, { writeHead(code: number) { status = code }, end(value: string) { body = value } } as ServerResponse, identity, config, annotator)).toBe(true)
  return { status, body: JSON.parse(body) }
}

it('persists state using verified identity, reports history and returns original receipt on a late retry', async () => {
  const { annotator, input, comment } = await fixture()
  const first = await call(annotator, input)
  expect(first.status).toBe(200)
  expect(first.body.resolution).toMatchObject({ id: input.id, revision: 1, status: 'resolved', author_id: 'user' })
  const reopened = await call(annotator, { ...input, id: randomUUID(), expected_revision: 1, status: 'open' })
  expect(reopened.status).toBe(200)
  expect((await call(annotator, input)).body).toEqual(first.body)
  const history = await call(annotator, undefined, '/lumo/api/diff-review/comments/state?session=s1&comment=' + comment.id)
  expect(history.body.history).toEqual([first.body.resolution, reopened.body.resolution])
  const view = await call(annotator, undefined, '/lumo/api/diff-review?session=s1')
  expect(view.body).toMatchObject({ comment_state_enabled: true, comments: [{ resolution: { revision: 2, status: 'open' } }] })
})

it('reports stale concurrent edits as conflicts and preserves the winner', async () => {
  const { annotator, input, store } = await fixture()
  const results = await Promise.all([call(annotator, input), call(annotator, { ...input, id: randomUUID() })])
  expect(results.map(row => row.status).sort()).toEqual([200, 409])
  expect((await store.list('realm', 's1'))[0]!.resolution?.revision).toBe(1)
})

it.each([{ author_id: 'forged' }, { realm: 'other' }, { expected_revision: -1 }, { expected_revision: 1000 }, { status: 'approved' }, { comment_id: '../secret' }])('rejects invalid or forged state request %o', async patch => {
  const { annotator, input, store, comment } = await fixture()
  expect((await call(annotator, { ...input, ...patch })).status).toBe(400)
  expect(await store.history('realm', 's1', comment.id)).toEqual([])
})

it('keeps stale comments readable while refusing to resolve a missing or altered attribution', async () => {
  const { annotator, input, query, comment } = await fixture()
  for (const rows of [[], [{ ...entry, after: 'newer' }], [{ ...entry, session_id: 'other' }]]) {
    query.mockResolvedValue(rows)
    expect((await call(annotator, input)).status).toBe(409)
  }
  expect((await call(annotator, undefined, '/lumo/api/diff-review/comments/state?session=s1&comment=' + comment.id)).status).toBe(200)
})

it.each([{ owner_user_id: 'other' }, { realm: 'other' }, { project_id: 'other' }, { state: 'failed' }])('rechecks ownership before reading comments/history or writing state %o', async patch => {
  const { annotator, input, query, store, comment } = await fixture()
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify({ owner: { ...owner, ...patch } }))))
  const list = vi.spyOn(store, 'list')
  expect((await call(annotator, input)).status).toBe(403)
  expect((await call(annotator, undefined, '/lumo/api/diff-review/comments/state?session=s1&comment=' + comment.id)).status).toBe(403)
  expect(query).not.toHaveBeenCalled(); expect(list).not.toHaveBeenCalled()
})

it('reports unavailable state support and rejects unsupported methods or repeated session keys', async () => {
  const { annotator, input, query } = await fixture()
  expect((await call({ query }, input)).status).toBe(503)
  expect((await call(annotator, input, '/lumo/api/diff-review/comments/state?session=s1', 'DELETE')).status).toBe(405)
  expect((await call(annotator, input, '/lumo/api/diff-review/comments/state?session=s1&session=s2')).status).toBe(400)
})
