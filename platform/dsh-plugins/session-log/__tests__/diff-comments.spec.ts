import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { DiskDiffCommentStore, diffVersionDigest } from '../src/diff-comments.ts'
import type { DiffComment, DiffReviewEntry } from '../../../shared/seam-contracts/diff-attribution.ts'
const directories: string[] = []
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }) })
const entry: DiffReviewEntry = { version: 1, session_id: 'session', seq: 1, time: 1, agent_id: 'agent', model_id: 'model', provider_id: 'provider', call_id: 'call', tool: 'write', source: 'file-snapshot', file: 'a.ts', before: 'before', after: 'after' }
it('binds versions to content and provenance', () => {
  for (const patch of [{ after: 'changed' }, { before: 'changed' }, { model_id: 'other' }, { seq: 2 }, { call_id: 'other' }]) expect(diffVersionDigest({ ...entry, ...patch })).not.toBe(diffVersionDigest(entry))
})
it('durably restores comments, isolates realm/session and makes exact retry idempotent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lumo-comments-')); directories.push(directory)
  const store = new DiskDiffCommentStore(directory), comment: DiffComment = { id: '00000000-0000-4000-8000-000000000001', realm: 'r', session_id: 's', author_id: 'u', created_at: 1, entry_seq: 1, call_id: 'c', file: 'a.ts', version_digest: diffVersionDigest(entry), text: 'review' }
  await store.add(comment)
  const restored = new DiskDiffCommentStore(directory)
  expect(await restored.list('r', 's')).toEqual([comment])
  expect(await restored.list('other', 's')).toEqual([])
  expect(await restored.list('r', 'other')).toEqual([])
  expect(await restored.add({ ...comment, created_at: 2 })).toEqual(comment)
  await expect(restored.add({ ...comment, text: 'changed' })).rejects.toThrow('retry differs')
})
