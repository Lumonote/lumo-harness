import type { Pool } from 'pg'
import { randomUUID } from 'node:crypto'
import { cancelPlacement, type PlacementIdentity, type PlacementResult } from './client.ts'

export interface PlacementRecovery {
  /** Atomically reserves setup; undefined means another process owns or cleans it. */
  begin(childId: string, timeoutMs: number): Promise<string | undefined>
  /** Persist scheduler assignment only while this process still owns setup. */
  recordPlacement(childId: string, ownerToken: string, placement: PlacementResult): Promise<boolean>
  /** Only the current owner token may remove its setup reservation. */
  finish(childId: string, ownerToken: string): Promise<boolean>
  /** A stale owner cannot overwrite a successor/sweeper's cancellation claim. */
  cancel(childId: string, placement: PlacementResult | undefined, ownerToken: string): Promise<void>
}

export const PLACEMENT_RECOVERY_DDL = `CREATE TABLE IF NOT EXISTS subagent_placement_cleanup (
  realm TEXT NOT NULL, child_id TEXT NOT NULL, attempt INTEGER, node_id TEXT,
  expires_at TIMESTAMPTZ NOT NULL, cancellation_needed BOOLEAN NOT NULL DEFAULT false,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(), claim_token TEXT,
  PRIMARY KEY(realm,child_id)
)`

/** Records intent before placement so ambiguous POSTs are cancelled after a parent crash. */
export class PgPlacementRecovery implements PlacementRecovery {
  constructor(private readonly pool: Pool, private readonly identity: Omit<PlacementIdentity, 'childId'>) {}
  async init(): Promise<void> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(671839417)')
      await client.query(PLACEMENT_RECOVERY_DDL)
      // Older deployments may have created this table before claim fencing
      // was introduced. Keep plugin startup safe without requiring a manual
      // migration step.
      await client.query('ALTER TABLE subagent_placement_cleanup ADD COLUMN IF NOT EXISTS claim_token TEXT')
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }

  async begin(childId: string, timeoutMs: number): Promise<string | undefined> {
    const ownerToken = randomUUID()
    const result = await this.pool.query(`INSERT INTO subagent_placement_cleanup(realm,child_id,expires_at,claim_token)
      VALUES($1,$2,now()+$3 * interval '1 millisecond',$4) ON CONFLICT(realm,child_id) DO NOTHING
      RETURNING child_id`, [this.identity.realm, childId, timeoutMs, ownerToken])
    return result.rowCount === 1 ? ownerToken : undefined
  }
  async recordPlacement(childId: string, ownerToken: string, placement: PlacementResult): Promise<boolean> {
    const result = await this.pool.query(`UPDATE subagent_placement_cleanup SET attempt=$4,node_id=$5
      WHERE realm=$1 AND child_id=$2 AND claim_token=$3 AND cancellation_needed=false`,
    [this.identity.realm, childId, ownerToken, placement.attempt, placement.nodeId])
    return result.rowCount === 1
  }
  async finish(childId: string, ownerToken: string): Promise<boolean> {
    const result = await this.pool.query(`DELETE FROM subagent_placement_cleanup
      WHERE realm=$1 AND child_id=$2 AND claim_token=$3 AND cancellation_needed=false`, [this.identity.realm, childId, ownerToken])
    return result.rowCount === 1
  }
  async cancel(childId: string, placement: PlacementResult | undefined, ownerToken: string): Promise<void> {
    const claimed = await this.pool.query(`UPDATE subagent_placement_cleanup SET cancellation_needed=true,attempt=$4,node_id=$5,
      next_attempt_at=now()+interval '30 seconds'
      WHERE realm=$1 AND child_id=$2 AND claim_token=$3 AND cancellation_needed=false RETURNING child_id`,
    [this.identity.realm, childId, ownerToken, placement?.attempt ?? null, placement?.nodeId ?? null])
    if (!claimed.rowCount) return
    try {
      if (await cancelPlacement({ ...this.identity, childId, ...placement })) {
        await this.pool.query(`DELETE FROM subagent_placement_cleanup WHERE realm=$1 AND child_id=$2 AND claim_token=$3 AND cancellation_needed=true`,
          [this.identity.realm, childId, ownerToken])
      } else {
        await this.pool.query(`UPDATE subagent_placement_cleanup SET claim_token=NULL,next_attempt_at=now()+interval '5 seconds'
          WHERE realm=$1 AND child_id=$2 AND claim_token=$3`, [this.identity.realm, childId, ownerToken])
      }
    } catch (error) {
      await this.pool.query(`UPDATE subagent_placement_cleanup SET claim_token=NULL,next_attempt_at=now()+interval '5 seconds'
        WHERE realm=$1 AND child_id=$2 AND claim_token=$3`, [this.identity.realm, childId, ownerToken]).catch(() => {})
      throw error
    }
  }
  async sweep(): Promise<void> {
    const token = randomUUID()
    const claimed = await this.pool.query<{ child_id: string; attempt: number | null; node_id: string | null }>(`WITH picked AS (
      SELECT realm,child_id FROM subagent_placement_cleanup WHERE realm=$1
        AND (cancellation_needed OR expires_at<=now()) AND next_attempt_at<=now()
      ORDER BY next_attempt_at LIMIT 8 FOR UPDATE SKIP LOCKED
    ) UPDATE subagent_placement_cleanup c SET cancellation_needed=true,claim_token=$2,next_attempt_at=now()+interval '30 seconds'
      FROM picked p WHERE c.realm=p.realm AND c.child_id=p.child_id RETURNING c.child_id,c.attempt,c.node_id`, [this.identity.realm, token])
    for (const item of claimed.rows) {
      try {
        const done = await cancelPlacement({ ...this.identity, childId: item.child_id,
          ...(item.attempt && item.node_id ? { attempt: item.attempt, nodeId: item.node_id } : {}) })
        if (done) await this.pool.query('DELETE FROM subagent_placement_cleanup WHERE realm=$1 AND child_id=$2 AND claim_token=$3', [this.identity.realm, item.child_id, token])
      } finally {
        await this.pool.query(`UPDATE subagent_placement_cleanup SET claim_token=NULL,next_attempt_at=now()+interval '5 seconds'
          WHERE realm=$1 AND child_id=$2 AND claim_token=$3`, [this.identity.realm, item.child_id, token])
      }
    }
  }
}
