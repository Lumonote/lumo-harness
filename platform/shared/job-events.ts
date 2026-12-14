import type { PoolClient } from 'pg'
import type { JobRef, TerminalJobStatus } from './seam-contracts/job-virtualization.ts'

type UnsequencedJobResultEvent =
  | { type: 'job/started'; ref: JobRef; kind: string; label: string; startedAt: number }
  | { type: 'job/output'; ref: JobRef; text: string }
  | { type: 'job/finished'; ref: JobRef; status: TerminalJobStatus; detail?: string; finishedAt: number }

// The caller owns the transaction and the execution row lock.
export async function appendJobEvent(
  client: PoolClient,
  event: UnsequencedJobResultEvent,
): Promise<void> {
  const seq = await nextSeq(client, event.ref.sessionRef)
  if (event.type === 'job/started') {
    await client.query(
      `INSERT INTO job_result_event
       (session_ref,seq,event_type,node_id,job_id,kind,label,event_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [event.ref.sessionRef, seq, event.type, event.ref.node, event.ref.jobId, event.kind, event.label, event.startedAt],
    )
  } else if (event.type === 'job/output') {
    await client.query(
      `INSERT INTO job_result_event (session_ref,seq,event_type,node_id,job_id,text,event_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [event.ref.sessionRef, seq, event.type, event.ref.node, event.ref.jobId, event.text, Date.now()],
    )
  } else {
    await client.query(
      `INSERT INTO job_result_event
       (session_ref,seq,event_type,node_id,job_id,status,detail,event_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [event.ref.sessionRef, seq, event.type, event.ref.node, event.ref.jobId, event.status,
        event.detail ?? null, event.finishedAt],
    )
  }
}

async function nextSeq(client: PoolClient, sessionRef: string): Promise<number> {
  const result = await client.query<{ seq: string | number }>(
    `INSERT INTO job_event_seq (session_ref, next_seq) VALUES ($1, 2)
     ON CONFLICT (session_ref) DO UPDATE SET next_seq = job_event_seq.next_seq + 1
     RETURNING next_seq - 1 AS seq`,
    [sessionRef],
  )
  return Number(result.rows[0]!.seq)
}
