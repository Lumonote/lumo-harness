import type pg from 'pg';
import { qualityTracePrefix, type QualityEvidenceRequest, type QualityMeterEvidence } from '../../../shared/seam-contracts/quality-evidence.ts';
/** Read only. Never substitutes zero, rate estimates, or an aggregate trace total. */
export class PgQualityEvidence implements QualityMeterEvidence {
    constructor(private readonly pool: pg.Pool) { }
    async read(input: QualityEvidenceRequest) {
        if (!input.traceId.startsWith(qualityTracePrefix(input.realm, input.userId, input.projectId)) || !input.sessionRef?.trim())
            throw new Error('Quality evidence identity mismatch');
        const { rows } = await this.pool.query(`SELECT id,phase,usage_state,settlement FROM llm_meter_intents
      WHERE trace_id=$1 AND context->>'sessionRef'=$2 AND context->>'userId'=$3 AND context->>'projectId'=$4
      AND (realm='' OR realm=$5) ORDER BY id`, [input.traceId, input.sessionRef, input.userId, input.projectId, input.realm]);
        const refs = rows.map(row => `meter-intent:${row.id}`);
        if (!rows.length || rows.some(row => row.phase !== 'settled' || row.usage_state !== 'known'
            || typeof row.settlement?.costUsd !== 'number' || !Number.isFinite(row.settlement.costUsd) || row.settlement.costUsd < 0))
            return { complete: false, microusd: null, refs };
        const microusd = Math.ceil(rows.reduce((total, row) => total + row.settlement.costUsd * 1e6, 0) - 1e-8);
        return Number.isSafeInteger(microusd) && microusd >= 0 ? { complete: true, microusd, refs } : { complete: false, microusd: null, refs };
    }
}
