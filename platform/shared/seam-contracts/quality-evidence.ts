import { createHash } from 'node:crypto';
export interface QualityEvidenceRequest {
    realm: string;
    userId: string;
    projectId: string;
    sessionRef: string;
    traceId: string;
}
export interface QualityMeterEvidence {
    read(input: QualityEvidenceRequest): Promise<{
        complete: boolean;
        microusd: number | null;
        refs: string[];
    }>;
}
/** Native intents use exact trusted identity and a realm-bound trace namespace. */
export function qualityTracePrefix(realm: string, userId: string, projectId: string): string {
    if (![realm, userId, projectId].every(v => typeof v === 'string' && v.trim()))
        throw new Error('Quality evidence requires complete identity');
    return `quality:${createHash('sha256').update(JSON.stringify([realm, userId, projectId])).digest('hex')}:`;
}
