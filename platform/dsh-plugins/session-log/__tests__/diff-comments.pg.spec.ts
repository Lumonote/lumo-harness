import { expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { DiffCommentConflict, type DiffComment, type DiffCommentChange } from '../../../shared/seam-contracts/diff-attribution.ts'
import { PgSessionLog } from '../src/pg-log.ts'
import { schemaDsn } from './pg-schema.ts'
const DSN = process.env['SESSION_LOG_TEST_DSN'] ?? process.env['LUMO_TEST_PG_DSN']
const live = DSN ? it : it.skip
live('PG comments survive writer restart, isolate identities and reject conflicting retries', async () => {
  const dsn = await schemaDsn(DSN!, 'diff_comments_test'), first = new PgSessionLog(dsn)
  await first.init()
  const session = randomUUID(), comment: DiffComment = { id: randomUUID(), realm: 'r', session_id: session, author_id: 'u', created_at: 1,
    entry_seq: 1, call_id: 'call', file: 'file.ts', version_digest: 'a'.repeat(64), text: 'review' }
  try { await first.diffComments.add(comment) } finally { await first.close() }
  const second = new PgSessionLog(dsn)
  try {
    await second.init()
    expect(await second.diffComments.list('r', session)).toEqual([comment])
    expect(await second.diffComments.list('other', session)).toEqual([])
    expect(await second.diffComments.list('r', 'other')).toEqual([])
    const repeated = await Promise.all([second.diffComments.add({ ...comment, created_at: 2 }), second.diffComments.add({ ...comment, created_at: 3 })])
    expect(repeated).toEqual([comment, comment])
    await expect(second.diffComments.add({ ...comment, text: 'conflict' })).rejects.toThrow('retry differs')
    expect(await second.diffComments.list('r', session)).toEqual([comment])
  } finally { await second.close() }
})

live('PG comment state serializes writers, survives restart and preserves idempotent history', async () => {
  const dsn = await schemaDsn(DSN!, 'diff_comments_state_test'), first = new PgSessionLog(dsn), second = new PgSessionLog(dsn)
  await first.init(); await second.init()
  const session = randomUUID(), comment: DiffComment = { id: randomUUID(), realm: 'r', session_id: session, author_id: 'u', created_at: 1,
    entry_seq: 1, call_id: 'call', file: 'file.ts', version_digest: 'a'.repeat(64), text: 'review' }
  const change: DiffCommentChange = { id: randomUUID(), realm: 'r', session_id: session, comment_id: comment.id, version_digest: comment.version_digest,
    expected_revision: 0, status: 'resolved', author_id: 'reviewer', created_at: 2 }
  try {
    await first.diffComments.add(comment)
    const race = await Promise.allSettled([first.diffComments.change(change), second.diffComments.change({ ...change, id: randomUUID() })])
    expect(race.filter(row => row.status === 'fulfilled')).toHaveLength(1)
    expect((race.find(row => row.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(DiffCommentConflict)
    const winner = (await first.diffComments.history('r', session, comment.id))[0]!
    const original = { ...change, id: winner.id }
    const reopen: DiffCommentChange = { ...change, id: randomUUID(), expected_revision: 1, status: 'open', created_at: 3 }
    const repeat = await Promise.all([first.diffComments.change(reopen), second.diffComments.change({ ...reopen, created_at: 4 })])
    expect(repeat[0]).toEqual(repeat[1])
    expect(await first.diffComments.change({ ...original, created_at: 9 })).toEqual(winner)
    await expect(second.diffComments.change({ ...original, author_id: 'other' })).rejects.toBeInstanceOf(DiffCommentConflict)
    await expect(second.diffComments.change({ ...reopen, id: randomUUID() })).rejects.toBeInstanceOf(DiffCommentConflict)
    await expect(second.diffComments.change({ ...change, realm: 'other' })).rejects.toBeInstanceOf(DiffCommentConflict)
    expect(await second.diffComments.history('other', session, comment.id)).toEqual([])
    expect(await second.diffComments.history('r', 'other', comment.id)).toEqual([])
  } finally { await first.close(); await second.close() }
  const restarted = new PgSessionLog(dsn)
  try {
    await restarted.init()
    const history = await restarted.diffComments.history('r', session, comment.id)
    expect(history.map(row => row.status)).toEqual(['resolved', 'open'])
    expect(await restarted.diffComments.list('r', session)).toEqual([{ ...comment, resolution: history[1] }])
    expect(await restarted.diffComments.add(comment)).toEqual(comment)
  } finally { await restarted.close() }
})
