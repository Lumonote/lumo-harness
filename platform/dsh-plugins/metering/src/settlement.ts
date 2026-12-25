import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type pg from 'pg'
import type { BudgetState } from '../../../shared/seam-contracts/budget-policy.ts'
import type { MeterContext, MeterIntentInput, MeterObservation, MeterRecord, MeterResult } from '../../../shared/seam-contracts/metering.ts'

export const SETTLEMENT_DDL = readFileSync(new URL('../../../control-plane/metering-schema/settlement.sql', import.meta.url), 'utf8')
const active = "phase IN ('prepared','dispatched','pending')"
const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0

/** A durable liability exists before dispatch. Unknown/partial usage never becomes a free event. */
export class DurableMeter {
  constructor(private pool: pg.Pool, private stateOfTree: (row: any, need: number) => BudgetState) {}

  async begin(input: MeterIntentInput): Promise<MeterResult> {
    await this.expirePrepared()
    const { context: ctx } = input
    const scopeRef = ctx.budgetScopeRef ?? ctx.sessionRef
    const strict = input.strict === true
    const tokens = strict ? input.maxTokens : 1
    if (!Number.isSafeInteger(tokens) || tokens! <= 0) throw new Error('strict metering requires a positive maxTokens bound')
    if (strict && (!valid(input.rateIn) || !valid(input.rateOut))) throw new Error('strict metering requires known rates')
    const cents = strict ? tokens! * Math.max(input.rateIn!, input.rateOut!) / 1e4 : 0
    if (!Number.isFinite(cents)) throw new Error('invalid reservation cost')
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      let state: BudgetState = 'within'
      const severity = { within: 0, soft: 1, overdraft: 2, hard: 3 }
      for (const [kind, id, key] of [['user', ctx.userId, 'userId'], ['project', ctx.projectId, 'projectId']]) {
        const row = (await client.query('SELECT * FROM budget_trees WHERE kind=$1 AND id=$2 FOR UPDATE', [kind, id])).rows[0]
        const held = (await client.query(`SELECT coalesce(sum(greatest(reserved_tokens-coalesce(accounted_tokens,0),0)),0) n FROM llm_meter_intents WHERE strict AND ${active} AND context->>$1=$2`, [key, id])).rows[0]
        const next = this.stateOfTree(row, tokens! + Number(held.n))
        if (next === 'hard') { await client.query('ROLLBACK'); return { approved: false, state: 'hard', reason: kind === 'user' ? 'denied-user-budget' : 'denied-project-budget', ledgerRef: '' } }
        if (severity[next] > severity[state]) state = next
      }
      const cap = (await client.query(`SELECT * FROM budget_scope_caps WHERE scope='governed-run' AND id=$1 FOR UPDATE`, [scopeRef])).rows[0]
      if (cap) {
        const held = (await client.query(`SELECT coalesce(sum(reserved_cents),0) n FROM llm_meter_intents WHERE strict AND ${active} AND scope_ref=$1`, [scopeRef])).rows[0]
        const spent = Number(cap.spent_cents) + Number(held.n)
        if (spent >= Number(cap.cap_cents) || spent + cents > Number(cap.cap_cents)) {
          await client.query('ROLLBACK'); return { approved: false, state: 'hard', reason: 'denied-scope-budget', ledgerRef: '' }
        }
      }
      const id = randomUUID()
      await client.query(`INSERT INTO llm_meter_intents(id,context,trace_id,logical_model,actual_model,deployment_id,rate_in,rate_out,strict,reserved_tokens,reserved_cents,scope_ref,realm)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, [id, JSON.stringify(ctx), input.traceId, input.logicalModel, input.actualModel, input.deploymentId, input.rateIn ?? null, input.rateOut ?? null, strict, strict ? tokens : 0, cents, scopeRef, ctx.realm ?? ''])
      await client.query('COMMIT')
      return { approved: true, reason: 'ok', state, ledgerRef: id }
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e } finally { client.release() }
  }

  /** Compatibility seam receives a completed call without a pre-dispatch quote. */
  async importUnpriced(record: MeterRecord): Promise<void> {
    const observed: MeterObservation = { state: record.inputTokens !== undefined && record.outputTokens !== undefined ? 'known' : 'estimated', inputTokens: record.inputTokens, outputTokens: record.outputTokens, actualModel: record.model }
    const tokens = record.inputTokens !== undefined && record.outputTokens !== undefined ? record.inputTokens + record.outputTokens : record.tokens
    if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error('invalid known token consumption')
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`INSERT INTO llm_meter_intents(id,context,trace_id,logical_model,actual_model,deployment_id,phase,usage_state,observed,scope_ref,accounted_tokens,realm)
        VALUES($1,$2,$3,$4,$4,$5,'pending',$6,$7,$8,$9,$10)`, [randomUUID(), JSON.stringify(record.context), record.traceId ?? 'legacy-llm-cross-section', record.model, `legacy:${record.model}`, observed.state, JSON.stringify(observed), record.context.budgetScopeRef ?? record.context.sessionRef, tokens, record.context.realm ?? ''])
      for (const [kind, owner] of [['user', record.context.userId], ['project', record.context.projectId]]) await client.query('UPDATE budget_trees SET budget=budget-$3 WHERE kind=$1 AND id=$2', [kind, owner, tokens])
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error } finally { client.release() }

  }

  async dispatch(id: string): Promise<void> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT id FROM llm_meter_intents WHERE id=$1 FOR UPDATE', [id])
      const result = await client.query(`UPDATE llm_meter_intents SET phase='dispatched',updated_at=now() WHERE id=$1 AND phase='prepared'
        AND prepared_expires_at>clock_timestamp() AND created_at>clock_timestamp()-interval '2 minutes'`, [id])
      if (result.rowCount !== 1) throw new Error('intent is not dispatchable')
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error } finally { client.release() }

  }

  /** Only callers that have not dispatched may release. Unknown upstream outcome retains liability. */
  async release(id: string): Promise<void> {
    await this.pool.query(`UPDATE llm_meter_intents SET phase='released',updated_at=now() WHERE id=$1 AND phase='prepared'`, [id])
  }

  async observe(id: string, observation: MeterObservation): Promise<void> {
    await this.pool.query(`UPDATE llm_meter_intents SET observed=$2,usage_state=$3,upstream_request_id=$4,phase='pending',updated_at=now()
      WHERE id=$1 AND phase IN ('dispatched','pending')`, [id, JSON.stringify(observation), observation.state, observation.upstreamRequestId ?? ''])
    if (observation.state === 'known') await this.settle(id)
  }

  /** Local process retry and authenticated gateway reconciliation use the same atomic settlement. */
  async settle(id: string, override?: MeterObservation, actor = '', evidence = ''): Promise<boolean> {
    if (override && (!actor.trim() || !evidence.trim() || override.state !== 'known')) throw new Error('reconciliation requires actor, evidence and known usage')
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const intent = (await client.query('SELECT * FROM llm_meter_intents WHERE id=$1 FOR UPDATE', [id])).rows[0]
      if (!intent) throw new Error('unknown metering intent')
      if (intent.phase === 'settled' || intent.phase === 'released') { await client.query('COMMIT'); return false }
      const observation = override ?? intent.observed as MeterObservation | undefined
      if (override && (intent.rate_in == null || intent.rate_out == null) && valid(override.rateIn) && valid(override.rateOut)) {
        intent.rate_in = override.rateIn; intent.rate_out = override.rateOut
      }
      if (!observation || observation.state !== 'known') { await client.query('COMMIT'); return false }
      const { inputTokens, outputTokens } = observation
      if (![inputTokens, outputTokens].every(n => valid(n) && Number.isSafeInteger(n))) throw new Error('invalid known usage')
      const tokens = inputTokens! + outputTokens!
      if (!Number.isSafeInteger(tokens)) throw new Error('invalid settlement amount')
      const ctx: MeterContext = { ...intent.context }
      if (intent.realm) ctx.realm = intent.realm
      else delete ctx.realm
      const delta = tokens - Number(intent.accounted_tokens ?? 0)
      for (const [kind, owner] of [['user', ctx.userId], ['project', ctx.projectId]]) await client.query('UPDATE budget_trees SET budget=budget-$3 WHERE kind=$1 AND id=$2', [kind, owner, delta])
      await client.query(`UPDATE llm_meter_intents SET accounted_tokens=$2,observed=$3,usage_state='known',updated_at=now() WHERE id=$1`, [id, tokens, JSON.stringify(observation)])
      if (intent.rate_in == null || intent.rate_out == null) { await client.query('COMMIT'); return false }
      const costUsd = (inputTokens! * Number(intent.rate_in) + outputTokens! * Number(intent.rate_out)) / 1e6
      if (!valid(costUsd)) throw new Error('invalid settlement amount')
      await client.query(`UPDATE budget_scope_caps SET spent_cents=spent_cents+$2 WHERE scope='governed-run' AND id=$1`, [intent.scope_ref ?? ctx.sessionRef, costUsd * 100])
      const event = { context: ctx, costType: 'llm.tokens', qty: tokens, unit: 'tokens', traceId: intent.trace_id, emitter: 'metering:llm-cross-section', tokens, costUsd,
        model: observation.actualModel || intent.actual_model, logicalModel: intent.logical_model, deploymentId: intent.deployment_id,
        usageState: 'known', upstreamRequestId: observation.upstreamRequestId ?? intent.upstream_request_id, rateIn: Number(intent.rate_in), rateOut: Number(intent.rate_out), intentId: id }
      await client.query('INSERT INTO usage_event_outbox(event_key,payload) VALUES($1,$2)', [`llm:${id}`, JSON.stringify(event)])
      await client.query(`UPDATE llm_meter_intents SET phase='settled',usage_state='known',observed=$2,settlement=$3,actor=$4,evidence=$5,upstream_request_id=$6,rate_in=$7,rate_out=$8,updated_at=now() WHERE id=$1`,
        [id, JSON.stringify(observation), JSON.stringify(event), actor, evidence, event.upstreamRequestId, intent.rate_in, intent.rate_out])
      await client.query('COMMIT'); return true
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e } finally { client.release() }
  }

  async expirePrepared(): Promise<void> {
    await this.pool.query(`UPDATE llm_meter_intents SET phase='released',updated_at=now(),evidence='prepared lease expired before dispatch'
      WHERE phase='prepared' AND (prepared_expires_at<=clock_timestamp() OR created_at<=clock_timestamp()-interval '2 minutes')`)
  }

  async retry(limit = 100): Promise<number> {
    await this.expirePrepared()
    const rows = (await this.pool.query(`SELECT id FROM llm_meter_intents WHERE phase='pending' AND usage_state='known' AND (accounted_tokens IS NULL OR (rate_in IS NOT NULL AND rate_out IS NOT NULL)) ORDER BY created_at LIMIT $1`, [limit])).rows
    let count = 0
    for (const row of rows) if (await this.settle(row.id)) count++
    return count
  }
}
