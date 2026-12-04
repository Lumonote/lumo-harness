import { randomUUID } from 'node:crypto'
import type pg from 'pg'
import type { MeterDelegationRef, MeterDelegationStore, SessionMeterAttribution } from '../../../shared/seam-contracts/meter-attribution.ts'

/** Opaque, one-use capabilities issued by the trusted parent process. The wire
 * carries no caller-selected owner or monetary pool. All descendants retain
 * the root pool and the original priced-route authority. */
export class PgMeterDelegations implements MeterDelegationStore {
  constructor(private readonly pool: pg.Pool) {}

  async issue(realm: string, parentSession: string, childSession: string, attribution: SessionMeterAttribution): Promise<MeterDelegationRef> {
    if (![realm, parentSession, childSession, attribution.budgetScopeRef].every(v => typeof v === 'string' && v.trim())) throw new Error('metering: incomplete delegation identity')
    const parent = (await this.pool.query('SELECT id,realm FROM llm_meter_delegations WHERE child_session=$1', [parentSession])).rows[0]
    if (parent) {
      if (parent.realm !== realm) throw new Error('metering: delegation realm mismatch')
      await this.assertActive(parent)
    }
    const id = randomUUID()
    await this.pool.query('INSERT INTO llm_meter_delegations(id,realm,parent_session,child_session,attribution,parent_id) VALUES($1,$2,$3,$4,$5,$6)',
      [id, realm, parentSession, childSession, JSON.stringify(attribution), parent?.id ?? null])
    return { id }
  }

  async adopt(ref: MeterDelegationRef, realm: string, parentSession: string, childSession: string): Promise<SessionMeterAttribution> {
    const row = (await this.pool.query(`UPDATE llm_meter_delegations SET adopted_at=now(),expires_at=now()+interval '24 hours'
      WHERE id=$1 AND realm=$2 AND parent_session=$3 AND child_session=$4 AND adopted_at IS NULL AND revoked_at IS NULL AND expires_at>now() RETURNING attribution`,
      [ref.id, realm, parentSession, childSession])).rows[0]
    if (!row) throw new Error('metering: invalid, expired or already adopted delegation')
    await this.assertActive(ref)
    return row.attribution as SessionMeterAttribution
  }

  async assertActive(ref: MeterDelegationRef): Promise<void> {
    const result = (await this.pool.query(`WITH RECURSIVE chain AS (
      SELECT id,parent_id,revoked_at,expires_at,adopted_at FROM llm_meter_delegations WHERE id=$1
      UNION ALL SELECT p.id,p.parent_id,p.revoked_at,p.expires_at,p.adopted_at FROM llm_meter_delegations p JOIN chain c ON p.id=c.parent_id
    ) SELECT count(*)>0 AND bool_and(revoked_at IS NULL AND expires_at>now() AND adopted_at IS NOT NULL) active FROM chain`, [ref.id])).rows[0]
    if (result?.active !== true) throw new Error('metering: delegated Session authority expired or was revoked')
  }

  async release(ref: MeterDelegationRef): Promise<void> {
    await this.pool.query('UPDATE llm_meter_delegations SET revoked_at=coalesce(revoked_at,now()) WHERE id=$1', [ref.id])
  }

  async revokeParent(sessionRef: string): Promise<void> {
    await this.pool.query('UPDATE llm_meter_delegations SET revoked_at=coalesce(revoked_at,now()) WHERE parent_session=$1', [sessionRef])
  }
}
