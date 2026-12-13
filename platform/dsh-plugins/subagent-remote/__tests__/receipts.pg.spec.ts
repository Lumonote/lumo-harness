import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PgSubagentReceipts, ReceiptConflictError } from '../../../shared/subagent-receipts.ts'
import type { ChildResultBody } from '../../../shared/seam-contracts/subagent-host.ts'

const dsn = process.env['LUMO_TEST_PG_DSN']
describe.skipIf(!dsn)('PostgreSQL callback receipts', () => {
  const schema = `lumo_subagent_${randomUUID().replaceAll('-', '')}`
  const admin = new pg.Pool({ connectionString: dsn })
  const pool = new pg.Pool({ connectionString: dsn, options: `-c search_path=${schema}` })
  const store = new PgSubagentReceipts(pool)
  const body: ChildResultBody = { runId: 'child', ok: true, stopReason: 'completed', structured: { a: 1, b: 2 } }
  const origin = 'http://parent.invalid'
  const url = `${origin}/subagent/result/child/0123456789abcdef`

  beforeAll(async () => {
    await admin.query(`CREATE SCHEMA ${schema}`)
    await store.init()
    await store.init()
  })
  afterAll(async () => {
    await pool.end()
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await admin.end()
  })

  it('turns a durable registration into an immutable, realm-scoped receipt', async () => {
    await store.register('realm', 'child', { secretHash: 'hash', attempt: 4 })
    expect(await store.get('realm', 'child')).toEqual({ secretHash: 'hash', attempt: 4 })
    await store.put('realm', { secretHash: 'hash', attempt: 4, body })
    expect(await new PgSubagentReceipts(pool).get('realm', 'child')).toEqual({ secretHash: 'hash', attempt: 4, body })
    await store.put('realm', { secretHash: 'hash', attempt: 4, body: { ...body, structured: { b: 2, a: 1 } } })
    await expect(store.put('realm', { secretHash: 'hash', attempt: 4, body: { ...body, stopReason: 'error' } })).rejects.toBeInstanceOf(ReceiptConflictError)
    await expect(store.register('realm', 'child', { secretHash: 'other', attempt: 4 })).rejects.toBeInstanceOf(ReceiptConflictError)
    expect(await store.get('other-realm', 'child')).toBeUndefined()
  })

  it('preserves immutable parent, owner and scheduler identity across restart', async () => {
    const registration = { secretHash: 'bound-hash', attempt: 3, nodeId: 'node-a',
      parentSessionId: 'parent', ownerUserId: 'owner' }
    const result = { ...body, runId: 'bound-child' }
    await store.register('realm', 'bound-child', registration)
    expect(await new PgSubagentReceipts(pool).get('realm', 'bound-child')).toEqual(registration)
    await store.put('realm', { ...registration, body: result })
    expect(await new PgSubagentReceipts(pool).get('realm', 'bound-child')).toEqual({ ...registration, body: result })
    for (const patch of [{ attempt: 4 }, { nodeId: 'other' }, { parentSessionId: 'other' }, { ownerUserId: 'other' }]) {
      await expect(store.register('realm', 'bound-child', { ...registration, ...patch })).rejects.toBeInstanceOf(ReceiptConflictError)
      await expect(store.put('realm', { ...registration, ...patch, body: result })).rejects.toBeInstanceOf(ReceiptConflictError)
    }
    expect(await store.get('other-realm', 'bound-child')).toBeUndefined()
  })

  it('elects one continuation identity and compare-and-swaps an aborted generation', async () => {
    const key = 'source:continuation-request'
    const reserved = await Promise.all([
      store.reserveContinuation('realm', key, 'candidate-a'),
      new PgSubagentReceipts(pool).reserveContinuation('realm', key, 'candidate-b'),
    ])
    expect(new Set(reserved).size).toBe(1)
    const oldId = reserved[0]!
    const rotated = await Promise.all([
      store.rotateContinuation('realm', key, oldId, 'replacement-a'),
      new PgSubagentReceipts(pool).rotateContinuation('realm', key, oldId, 'replacement-b'),
    ])
    expect(new Set(rotated).size).toBe(1)
    expect(rotated[0]).not.toBe(oldId)
    expect(await store.reserveContinuation('realm', key, 'candidate-c')).toBe(rotated[0])
  })

  it('upgrades an old inbox concurrently without inventing legacy recovery ownership', async () => {
    const legacySchema = schema + '_legacy'
    await admin.query('CREATE SCHEMA ' + legacySchema)
    const legacyPool = new pg.Pool({ connectionString: dsn, options: '-c search_path=' + legacySchema })
    try {
      await legacyPool.query(`CREATE TABLE subagent_callback_inbox (
        realm TEXT NOT NULL,run_id TEXT NOT NULL,secret_hash TEXT NOT NULL,payload JSONB NOT NULL,
        scheduler_attempt INTEGER,received_at TIMESTAMPTZ NOT NULL DEFAULT now(),PRIMARY KEY(realm,run_id))`)
      await legacyPool.query(`INSERT INTO subagent_callback_inbox(realm,run_id,secret_hash,payload,scheduler_attempt)
        VALUES('realm','legacy','old',$1,1)`, [JSON.stringify({ ...body, runId: 'legacy' })])
      const upgraded = new PgSubagentReceipts(legacyPool)
      await Promise.all([upgraded.init(), new PgSubagentReceipts(legacyPool).init(), upgraded.init()])
      expect(await upgraded.get('realm', 'legacy')).toEqual({ secretHash: 'old', attempt: 1, body: { ...body, runId: 'legacy' } })
      const registration = { secretHash: 'new', attempt: 2, nodeId: 'node', parentSessionId: 'parent', ownerUserId: 'owner' }
      await upgraded.register('realm', 'new', registration)
      expect(await upgraded.get('realm', 'new')).toEqual(registration)
    } finally {
      await legacyPool.end()
      await admin.query('DROP SCHEMA IF EXISTS ' + legacySchema + ' CASCADE')
    }
  })

  it('leases a receipt once, fences stale acknowledgments and retains delivered idempotency', async () => {
    await store.enqueue('realm', url, body)
    await store.enqueue('realm', url, { ...body, structured: { b: 2, a: 1 } })
    expect(await store.claim(['other-realm'], [origin], 'other')).toEqual([])
    expect(await store.claim(['realm'], ['http://other.invalid'], 'other')).toEqual([])
    const claims = (await Promise.all([
      store.claim(['realm'], [origin], 'one'), store.claim(['realm'], [origin], 'two'),
    ])).flat()
    expect(claims).toHaveLength(1)
    const old = claims[0]!
    await pool.query("UPDATE subagent_callback_outbox SET next_attempt_at=now()-interval '1 second'")
    const [current] = await store.claim(['realm'], [origin], 'new-owner')
    expect(current).toBeDefined()
    await store.acknowledge(old)
    expect((await pool.query('SELECT delivered_at FROM subagent_callback_outbox')).rows[0].delivered_at).toBeNull()
    await store.defer(old)
    expect((await pool.query('SELECT claim_token FROM subagent_callback_outbox')).rows[0].claim_token).toBe('new-owner')
    await store.acknowledge(current!)
    await store.enqueue('realm', url, body)
    expect(await store.claim(['realm'], [origin], 'replay')).toEqual([])
    await expect(store.enqueue('realm', url, { ...body, stopReason: 'error' })).rejects.toBeInstanceOf(ReceiptConflictError)
  })
})
