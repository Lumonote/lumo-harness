import { expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { DiffComment } from '../../../shared/seam-contracts/diff-attribution.ts'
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
