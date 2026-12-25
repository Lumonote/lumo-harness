import type { Pool } from 'pg'
import type { ChildResultBody } from './seam-contracts/subagent-host.ts'

export interface CallbackRegistration {
  secretHash: string
  attempt?: number
  nodeId?: string
  parentSessionId?: string
  ownerUserId?: string
  body?: ChildResultBody
}

export interface CallbackReceipt extends CallbackRegistration {
  body: ChildResultBody
}

export interface CallbackInbox {
  register(realm: string, runId: string, registration: CallbackRegistration): Promise<void>
  get(realm: string, runId: string): Promise<CallbackRegistration | undefined>
  put(realm: string, receipt: CallbackReceipt): Promise<void>
  /** Durable operation identity for adapter continuation retries. */
  reserveContinuation?(realm: string, requestKey: string, candidateChildId: string): Promise<string>
  /** CAS-rotate only after an unregistered continuation's placement is ABORTED. */
  rotateContinuation?(realm: string, requestKey: string, expectedChildId: string, replacementChildId: string): Promise<string>
}

export interface PendingCallback {
  realm: string
  runId: string
  url: string
  body: ChildResultBody
  claimToken: string
}

export interface CallbackOutboxStore {
  enqueue(realm: string, url: string, body: ChildResultBody): Promise<void>
  claim(realms: string[], origins: string[], token: string): Promise<PendingCallback[]>
  acknowledge(item: PendingCallback): Promise<void>
  defer(item: PendingCallback): Promise<void>
}

export class ReceiptConflictError extends Error {
  constructor() { super('subagent result receipt is immutable') }
}

const DDL = `
CREATE TABLE IF NOT EXISTS subagent_callback_outbox (
  realm TEXT NOT NULL,
  run_id TEXT NOT NULL,
  callback_url TEXT NOT NULL,
  callback_origin TEXT NOT NULL,
  payload JSONB NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  claim_token TEXT,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(realm,run_id)
);
CREATE INDEX IF NOT EXISTS subagent_callback_pending_idx
  ON subagent_callback_outbox(next_attempt_at) WHERE delivered_at IS NULL;
CREATE TABLE IF NOT EXISTS subagent_callback_inbox (
  realm TEXT NOT NULL,
  run_id TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  payload JSONB,
  scheduler_attempt INTEGER,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(realm,run_id)
);
ALTER TABLE subagent_callback_inbox ALTER COLUMN payload DROP NOT NULL;
ALTER TABLE subagent_callback_inbox ADD COLUMN IF NOT EXISTS scheduler_node_id TEXT;
ALTER TABLE subagent_callback_inbox ADD COLUMN IF NOT EXISTS parent_session_id TEXT;
ALTER TABLE subagent_callback_inbox ADD COLUMN IF NOT EXISTS owner_user_id TEXT;
CREATE TABLE IF NOT EXISTS subagent_adapter_continuations (
  realm TEXT NOT NULL, request_key TEXT NOT NULL, child_id TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(realm,request_key), UNIQUE(realm,child_id)
);`

/** Transport receipts are durable independently of the in-memory Agent handles. */
export class PgSubagentReceipts implements CallbackInbox, CallbackOutboxStore {
  constructor(private readonly pool: Pool) {}

  async init(): Promise<void> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(671839415)')
      await client.query(DDL)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  }

  async enqueue(realm: string, url: string, body: ChildResultBody): Promise<void> {
    const result = await this.pool.query(`INSERT INTO subagent_callback_outbox
      (realm,run_id,callback_url,callback_origin,payload) VALUES($1,$2,$3,$4,$5::jsonb)
      ON CONFLICT(realm,run_id) DO UPDATE SET run_id=EXCLUDED.run_id
      WHERE subagent_callback_outbox.callback_url=EXCLUDED.callback_url AND subagent_callback_outbox.payload=EXCLUDED.payload
      RETURNING run_id`, [realm, body.runId, url, new URL(url).origin, JSON.stringify(body)])
    if (result.rowCount !== 1) throw new ReceiptConflictError()
  }

  async claim(realms: string[], origins: string[], token: string): Promise<PendingCallback[]> {
    const result = await this.pool.query<{ realm: string; run_id: string; callback_url: string; payload: ChildResultBody }>(`
      WITH picked AS (
        SELECT realm,run_id FROM subagent_callback_outbox
        WHERE realm=ANY($1::text[]) AND callback_origin=ANY($2::text[]) AND delivered_at IS NULL AND next_attempt_at<=now()
        ORDER BY next_attempt_at,created_at LIMIT 8 FOR UPDATE SKIP LOCKED
      ) UPDATE subagent_callback_outbox o SET claim_token=$3,attempts=attempts+1,next_attempt_at=now()+interval '30 seconds'
      FROM picked p WHERE o.realm=p.realm AND o.run_id=p.run_id
      RETURNING o.realm,o.run_id,o.callback_url,o.payload`, [realms, origins, token])
    return result.rows.map(row => ({ realm: row.realm, runId: row.run_id, url: row.callback_url, body: row.payload, claimToken: token }))
  }

  async acknowledge(item: PendingCallback): Promise<void> {
    await this.pool.query(`UPDATE subagent_callback_outbox SET delivered_at=now(),claim_token=NULL
      WHERE realm=$1 AND run_id=$2 AND claim_token=$3 AND delivered_at IS NULL`, [item.realm, item.runId, item.claimToken])
  }

  async defer(item: PendingCallback): Promise<void> {
    await this.pool.query(`UPDATE subagent_callback_outbox SET claim_token=NULL,
      next_attempt_at=now()+LEAST(60,power(2,LEAST(attempts,6))) * interval '1 second'
      WHERE realm=$1 AND run_id=$2 AND claim_token=$3 AND delivered_at IS NULL`, [item.realm, item.runId, item.claimToken])
  }

  async register(realm: string, runId: string, registration: CallbackRegistration): Promise<void> {
    const result = await this.pool.query(`INSERT INTO subagent_callback_inbox(realm,run_id,secret_hash,scheduler_attempt,scheduler_node_id,parent_session_id,owner_user_id)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(realm,run_id) DO UPDATE SET run_id=EXCLUDED.run_id
      WHERE subagent_callback_inbox.secret_hash=EXCLUDED.secret_hash
        AND subagent_callback_inbox.scheduler_attempt IS NOT DISTINCT FROM EXCLUDED.scheduler_attempt
        AND subagent_callback_inbox.scheduler_node_id IS NOT DISTINCT FROM EXCLUDED.scheduler_node_id
        AND subagent_callback_inbox.parent_session_id IS NOT DISTINCT FROM EXCLUDED.parent_session_id
        AND subagent_callback_inbox.owner_user_id IS NOT DISTINCT FROM EXCLUDED.owner_user_id RETURNING run_id`,
    [realm, runId, registration.secretHash, registration.attempt ?? null, registration.nodeId ?? null,
      registration.parentSessionId ?? null, registration.ownerUserId ?? null])
    if (result.rowCount !== 1) throw new ReceiptConflictError()
  }

  async get(realm: string, runId: string): Promise<CallbackRegistration | undefined> {
    const result = await this.pool.query<{ secret_hash: string; payload: ChildResultBody | null; scheduler_attempt: number | null; scheduler_node_id: string | null; parent_session_id: string | null; owner_user_id: string | null }>(
      'SELECT secret_hash,payload,scheduler_attempt,scheduler_node_id,parent_session_id,owner_user_id FROM subagent_callback_inbox WHERE realm=$1 AND run_id=$2', [realm, runId])
    const row = result.rows[0]
    return row ? { secretHash: row.secret_hash, ...(row.payload == null ? {} : { body: row.payload }),
      ...(row.scheduler_attempt == null ? {} : { attempt: row.scheduler_attempt }),
      ...(row.scheduler_node_id == null ? {} : { nodeId: row.scheduler_node_id }),
      ...(row.parent_session_id == null ? {} : { parentSessionId: row.parent_session_id }),
      ...(row.owner_user_id == null ? {} : { ownerUserId: row.owner_user_id }) } : undefined
  }

  async put(realm: string, receipt: CallbackReceipt): Promise<void> {
    const result = await this.pool.query(`INSERT INTO subagent_callback_inbox(realm,run_id,secret_hash,payload,scheduler_attempt,scheduler_node_id,parent_session_id,owner_user_id)
      VALUES($1,$2,$3,$4::jsonb,$5,$6,$7,$8) ON CONFLICT(realm,run_id) DO UPDATE SET payload=EXCLUDED.payload,
        received_at=CASE WHEN subagent_callback_inbox.payload IS NULL THEN now() ELSE subagent_callback_inbox.received_at END
      WHERE subagent_callback_inbox.secret_hash=EXCLUDED.secret_hash
        AND (subagent_callback_inbox.payload IS NULL OR subagent_callback_inbox.payload=EXCLUDED.payload)
        AND subagent_callback_inbox.scheduler_attempt IS NOT DISTINCT FROM EXCLUDED.scheduler_attempt
        AND subagent_callback_inbox.scheduler_node_id IS NOT DISTINCT FROM EXCLUDED.scheduler_node_id
        AND subagent_callback_inbox.parent_session_id IS NOT DISTINCT FROM EXCLUDED.parent_session_id
        AND subagent_callback_inbox.owner_user_id IS NOT DISTINCT FROM EXCLUDED.owner_user_id
      RETURNING run_id`, [realm, receipt.body.runId, receipt.secretHash, JSON.stringify(receipt.body), receipt.attempt ?? null,
      receipt.nodeId ?? null, receipt.parentSessionId ?? null, receipt.ownerUserId ?? null])
    if (result.rowCount !== 1) throw new ReceiptConflictError()
  }

  async reserveContinuation(realm: string, requestKey: string, candidateChildId: string): Promise<string> {
    await this.pool.query(`INSERT INTO subagent_adapter_continuations(realm,request_key,child_id)
      VALUES($1,$2,$3) ON CONFLICT(realm,request_key) DO NOTHING`, [realm, requestKey, candidateChildId])
    const result = await this.pool.query<{ child_id: string }>(`SELECT child_id FROM subagent_adapter_continuations
      WHERE realm=$1 AND request_key=$2`, [realm, requestKey])
    if (!result.rows[0]) throw new Error('adapter continuation identity reservation was lost')
    return result.rows[0].child_id
  }

  async rotateContinuation(realm: string, requestKey: string, expectedChildId: string, replacementChildId: string): Promise<string> {
    const updated = await this.pool.query<{ child_id: string }>(`UPDATE subagent_adapter_continuations
      SET child_id=$4,generation=generation+1,updated_at=now()
      WHERE realm=$1 AND request_key=$2 AND child_id=$3 RETURNING child_id`,
    [realm, requestKey, expectedChildId, replacementChildId])
    if (updated.rows[0]) return updated.rows[0].child_id
    const current = await this.pool.query<{ child_id: string }>(`SELECT child_id FROM subagent_adapter_continuations
      WHERE realm=$1 AND request_key=$2`, [realm, requestKey])
    if (!current.rows[0]) throw new Error('adapter continuation identity reservation was lost')
    return current.rows[0].child_id
  }
}
