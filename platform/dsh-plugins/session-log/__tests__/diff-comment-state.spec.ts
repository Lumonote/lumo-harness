import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { DiskDiffCommentStore } from '../src/diff-comments.ts'
import { DiffCommentConflict, type DiffComment, type DiffCommentChange } from '../../../shared/seam-contracts/diff-attribution.ts'

const directories: string[] = []
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }) })
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'lumo-comment-state-')); directories.push(directory)
  const store = new DiskDiffCommentStore(directory)
  const comment: DiffComment = { id: randomUUID(), realm: 'realm', session_id: 'session', author_id: 'author', created_at: 1,
    entry_seq: 1, call_id: 'call', file: 'code.ts', version_digest: 'a'.repeat(64), text: '请检查边界' }
  await store.add(comment)
  const change: DiffCommentChange = { id: randomUUID(), realm: comment.realm, session_id: comment.session_id, comment_id: comment.id,
    version_digest: comment.version_digest, expected_revision: 0, status: 'resolved', author_id: 'reviewer', created_at: 2 }
  return { store, directory, comment, change }
}

it('restores resolved and reopened states and audit history without changing the original comment', async () => {
  const { store, directory, comment, change } = await fixture()
  const first = await store.change(change)
  const restarted = new DiskDiffCommentStore(directory)
  expect(await restarted.list('realm', 'session')).toEqual([{ ...comment, resolution: first }])
  const second = await restarted.change({ ...change, id: randomUUID(), expected_revision: 1, status: 'open', created_at: 3 })
  expect(await new DiskDiffCommentStore(directory).history('realm', 'session', comment.id)).toEqual([first, second])
  expect(await store.list('realm', 'session')).toEqual([{ ...comment, resolution: second }])
  const scope = (await readdir(directory))[0]!
  expect(JSON.parse(await readFile(join(directory, scope, comment.id + '.json'), 'utf8'))).toEqual(comment)
  // Replaying an acknowledged request cannot undo a subsequent reopen.
  expect(await restarted.change({ ...change, created_at: 4 })).toEqual(first)
  expect((await store.list('realm', 'session'))[0]!.resolution).toEqual(second)
  expect(await restarted.add({ ...comment, created_at: 8 })).toEqual(comment)
})

it('accepts one concurrent revision across independent stores and absorbs identical concurrent retries', async () => {
  const { store, directory, comment, change } = await fixture()
  const other = new DiskDiffCommentStore(directory)
  const contenders = await Promise.allSettled([store.change(change), other.change({ ...change, id: randomUUID() })])
  expect(contenders.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  const rejected = contenders.find(result => result.status === 'rejected') as PromiseRejectedResult
  expect(rejected.reason).toBeInstanceOf(DiffCommentConflict)
  expect(await store.history('realm', 'session', comment.id)).toHaveLength(1)
  const next: DiffCommentChange = { ...change, id: randomUUID(), expected_revision: 1, status: 'open', created_at: 3 }
  const repeated = await Promise.all([store.change(next), other.change({ ...next, created_at: 4 })])
  expect(repeated[0]).toEqual(repeated[1])
  expect(await store.history('realm', 'session', comment.id)).toHaveLength(2)
})

it('rejects changed retry content, stale revision, version mismatch and same-state changes', async () => {
  const { store, change } = await fixture()
  await expect(store.change({ ...change, status: 'open' })).rejects.toBeInstanceOf(DiffCommentConflict)
  await expect(store.change({ ...change, version_digest: 'b'.repeat(64) })).rejects.toBeInstanceOf(DiffCommentConflict)
  await store.change(change)
  for (const patch of [{ author_id: 'other' }, { status: 'open' as const }, { version_digest: 'b'.repeat(64) }, { expected_revision: 1 }, { id: randomUUID() }]) {
    await expect(store.change({ ...change, ...patch })).rejects.toBeInstanceOf(DiffCommentConflict)
  }
})

it('isolates realm/session and rejects invalid revisions, status and comment paths', async () => {
  const { store, change, comment } = await fixture()
  for (const patch of [{ realm: 'other' }, { session_id: 'other' }, { comment_id: '../outside' }, { expected_revision: -1 }, { expected_revision: 1.5 }, { expected_revision: 1000 }, { status: 'approved' }]) {
    await expect(store.change({ ...change, ...patch } as DiffCommentChange)).rejects.toThrow()
  }
  expect(await store.list('other', 'session')).toEqual([])
  expect(await store.history('realm', 'session', comment.id)).toEqual([])
})
