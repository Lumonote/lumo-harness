import type { Configuration, Json, QualityResults } from '../eval/schema.ts';
import type { QualityPolicy } from '../eval/gate.ts';
export interface QualityMember {
    role: string;
    provider: string;
    model: string;
    presetId: string;
    presetRevision: number;
    systemPrompt: string;
    skills: Array<{
        id: string;
        version: string;
        content: string;
    }>;
}
export interface QualityConfiguration {
    id: string;
    topology: Configuration['topology'];
    members: QualityMember[];
}
export interface QualityExecutionConfig {
    governanceUrl: string;
    taskId: string;
    projectId: string;
    configurations: QualityConfiguration[];
    timeoutMs?: number;
}
export interface QualityCollectInput {
    id: string;
    suiteId: string;
    configurationId: string;
    repetitions: number;
    signal?: AbortSignal;
}
export interface QualitySessionReceipt {
    sessionRef: string;
    traceId: string;
    role: string;
    provider: string;
    model: string;
    startedAt: string;
    finishedAt: string;
    output: string;
    completed: boolean;
    events: Json;
    meter: {
        complete: boolean;
        microusd: number | null;
        refs: string[];
    };
}
export interface QualityCollection {
    id: string;
    realm: string;
    ownerUserId: string;
    projectId: string;
    suiteId: string;
    suiteDigest: string;
    configuration: Configuration;
    executionDigest: string;
    memberVersions: Array<{
        role: string;
        presetRevision: number;
        promptDigest: string;
        skills: Array<{
            id: string;
            version: string;
            digest: string;
        }>;
    }>;
    repetitions: number;
    state: 'running' | 'completed' | 'failed' | 'cancelled';
    executorId: string;
    leaseUntil: string;
    startedAt: string;
    finishedAt: string | null;
    results: QualityResults;
    sessions: QualitySessionReceipt[];
    error: string | null;
}
export type QualityCollectionSummary = Pick<QualityCollection, 'id' | 'suiteId' | 'configuration' | 'executionDigest' | 'repetitions' | 'state' | 'startedAt' | 'finishedAt'>;
export interface QualityRecommendationInput {
    candidateId: string;
    baselineId?: string;
    policy: QualityPolicy;
}
