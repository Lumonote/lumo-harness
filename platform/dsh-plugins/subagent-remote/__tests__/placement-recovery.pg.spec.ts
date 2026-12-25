import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PgPlacementRecovery } from '../src/placement-recovery.ts'

const dsn = process.env['LUMO_TEST_PG_DSN']
describe.skipIf(!dsn)('durable placement cleanup', () => {
  const schema = `placement_recovery_${randomUUID().replaceAll('-', '')}`
  const admin = new pg.Pool({ connectionString: dsn })
  const pool = new pg.Pool({ connectionString: dsn, options: `-c search_path=${schema}` })
  const identity = { base: 'http://scheduler', realm: 'realm', controlPlaneToken: 'token' }
  const first = new PgPlacementRecovery(pool, identity)
  const count = async () => (await pool.query('SELECT count(*)::int AS n FROM subagent_placement_cleanup')).rows[0].n
  beforeAll(async () => { await admin.query(`CREATE SCHEMA ${schema}`); await first.init() })
  beforeEach(async () => { await pool.query('TRUNCATE subagent_placement_cleanup') })
  afterEach(() => vi.unstubAllGlobals())
  afterAll(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end() })

  it('cancels a placement left in flight by a crashed parent', async () => {
    await first.begin('child', 120_000)
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ state: 'ABORTED' }), { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    const restarted = new PgPlacementRecovery(pool, identity)
    await restarted.sweep()
    expect(fetch).not.toHaveBeenCalled()
    await pool.query("UPDATE subagent_placement_cleanup SET expires_at=now()-interval '1 second'")
    await restarted.sweep()
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch.mock.calls[0]?.[0]).toBe('http://scheduler/v1/tasks/child/cancel')
    expect(await count()).toBe(0)
  })

  it('atomically elects one setup owner for a deterministic child ID', async () => {
    const restarted = new PgPlacementRecovery(pool, identity)
    const claims = await Promise.all([
      first.begin('shared-child', 120_000),
      restarted.begin('shared-child', 120_000),
    ])
    expect(claims.filter(claim => claim !== undefined)).toHaveLength(1)
    expect(claims.filter(claim => claim === undefined)).toHaveLength(1)
    const ownerToken = claims.find((claim): claim is string => claim !== undefined)!
    expect(await first.finish('shared-child', ownerToken)).toBe(true)
    expect(await restarted.begin('shared-child', 120_000)).toEqual(expect.any(String))
  })

  it('fences stale setup owners after the sweeper takes over cancellation', async () => {
    const ownerToken = await first.begin('fenced-child', 120_000)
    expect(ownerToken).toBeDefined()
    expect(await first.recordPlacement('fenced-child', ownerToken!, { attempt: 7, nodeId: 'N7' })).toBe(true)
    await pool.query("UPDATE subagent_placement_cleanup SET expires_at=now()-interval '1 second'")
    let releaseCancellation!: (response: Response) => void
    let notifyCancellationStarted!: () => void
    const cancellationStarted = new Promise<void>(resolve => { notifyCancellationStarted = resolve })
    const heldCancellation = new Promise<Response>(resolve => { releaseCancellation = resolve })
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => { notifyCancellationStarted(); return heldCancellation })
      .mockResolvedValueOnce(new Response(JSON.stringify({ state: 'ABORTED' }), { status: 200 }))
    vi.stubGlobal('fetch', fetch)

    const sweeping = first.sweep()
    await cancellationStarted
    const claimed = (await pool.query(`SELECT cancellation_needed,claim_token,attempt,node_id
      FROM subagent_placement_cleanup WHERE realm=$1 AND child_id='fenced-child'`, [identity.realm])).rows[0]
    expect(claimed).toMatchObject({ cancellation_needed: true, attempt: 7, node_id: 'N7' })
    expect(claimed.claim_token).not.toBe(ownerToken)
    expect(await first.finish('fenced-child', ownerToken!)).toBe(false)
    await first.cancel('fenced-child', { attempt: 99, nodeId: 'stale-node' }, ownerToken!)
    expect((await pool.query(`SELECT claim_token,attempt,node_id FROM subagent_placement_cleanup
      WHERE realm=$1 AND child_id='fenced-child'`, [identity.realm])).rows[0]).toMatchObject({
      claim_token: claimed.claim_token, attempt: 7, node_id: 'N7',
    })
    releaseCancellation(new Response(JSON.stringify({ state: 'CANCELLING' }), { status: 202 }))
    await sweeping

    await pool.query("UPDATE subagent_placement_cleanup SET next_attempt_at=now()-interval '1 second' WHERE child_id='fenced-child'")
    await first.sweep()
    expect(await pool.query("SELECT child_id FROM subagent_placement_cleanup WHERE child_id='fenced-child'")).toMatchObject({ rowCount: 0 })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ attempt: 7, node_id: 'N7' })
  })

  it('keeps cancellation durable across an outage and waits for actual terminal state', async () => {
    const ownerToken = await first.begin('child', 120_000)
    expect(ownerToken).toBeDefined()
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new Error('scheduler offline'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ state: 'CANCELLING' }), { status: 202 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ state: 'ABORTED' }), { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    await expect(first.cancel('child', { attempt: 2, nodeId: 'N1' }, ownerToken!)).rejects.toThrow('offline')
    expect(await count()).toBe(1)
    const restarted = new PgPlacementRecovery(pool, identity)
    // Both the outage and the 202 schedule a retry. Advance the database deadline for each.
    const retry = async () => {
      await pool.query("UPDATE subagent_placement_cleanup SET next_attempt_at=now()-interval '1 second'")
      await restarted.sweep()
    }
    await retry()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(await count()).toBe(1)
    await retry()
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(await count()).toBe(0)
    for (const [, init] of fetch.mock.calls) expect(JSON.parse(String(init?.body))).toEqual({ attempt: 2, node_id: 'N1' })
  })

  it('does not cancel a placement after successful handoff', async () => {
    const ownerToken = await first.begin('child', 1)
    expect(ownerToken).toBeDefined()
    await first.recordPlacement('child', ownerToken!, { attempt: 1, nodeId: 'N1' })
    expect(await first.finish('child', ownerToken!)).toBe(true)
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await first.sweep()
    expect(fetch).not.toHaveBeenCalled()
    expect(await count()).toBe(0)
  })

  it('upgrades a cleanup table created before owner-token fencing', async () => {
    await pool.query('ALTER TABLE subagent_placement_cleanup DROP COLUMN claim_token')
    await expect(first.init()).resolves.toBeUndefined()
    const ownerToken = await first.begin('upgraded-child', 120_000)
    expect(ownerToken).toEqual(expect.any(String))
    expect(await first.finish('upgraded-child', ownerToken!)).toBe(true)
  })
})
