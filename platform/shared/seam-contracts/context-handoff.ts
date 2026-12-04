import { createHash } from 'node:crypto';
export interface HandoffPermissions {
    realm: string;
    ownerUserId: string;
    recipient: string;
    tools: string[];
}
export interface ContextHandoff {
    schema: 'lumo-context-handoff/v1';
    goal: {
        taskId: string;
        attempt: number;
        objective: string;
        acceptance: string;
        description: string;
    };
    decisions: string[];
    unfinished: string[];
    artifacts: Array<{
        taskId: string;
        version: number;
        digest: string;
        summary: string;
        truncated: boolean;
        sourceRefs: string[];
    }>;
    permissions: HandoffPermissions;
    sources: string[];
    createdAt: number;
    expiresAt: number;
    summaryBytes: number;
    invalidation: {
        taskDigest: string;
        sourceDigests: string[];
        policy: 'reauthorize-on-receipt';
    };
    digest: string;
}
function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== fields.length || fields.some(key => !Object.hasOwn(value, key)))
    throw new Error('Invalid handoff fields'); }
function text(value: unknown, max = 16000, empty = false): asserts value is string { if (typeof value !== 'string' || (!empty && !value.trim()) || Buffer.byteLength(value) > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(value))
    throw new Error('Invalid handoff text'); }
function texts(value: unknown, max = 100): asserts value is string[] { if (!Array.isArray(value) || value.length > max)
    throw new Error('Invalid handoff list'); for (const item of value)
    text(item); }
function hash(value: unknown) { if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value))
    throw new Error('Invalid handoff digest'); }
export function validateHandoff(value: ContextHandoff, scope: HandoffPermissions, now: number): ContextHandoff {
    exact(value, ['schema', 'goal', 'decisions', 'unfinished', 'artifacts', 'permissions', 'sources', 'createdAt', 'expiresAt', 'summaryBytes', 'invalidation', 'digest']);
    if (value.schema !== 'lumo-context-handoff/v1')
        throw new Error('Invalid handoff schema');
    exact(value.goal, ['taskId', 'attempt', 'objective', 'acceptance', 'description']);
    text(value.goal.taskId, 200);
    text(value.goal.objective);
    text(value.goal.acceptance, 16000, true);
    text(value.goal.description, 16000, true);
    if (!Number.isSafeInteger(value.goal.attempt) || value.goal.attempt < 1)
        throw new Error('Invalid handoff attempt');
    exact(value.permissions, ['realm', 'ownerUserId', 'recipient', 'tools']);
    text(value.permissions.realm, 200);
    text(value.permissions.ownerUserId, 200);
    text(value.permissions.recipient, 200);
    texts(value.permissions.tools);
    texts(value.decisions);
    texts(value.unfinished);
    texts(value.sources);
    exact(value.invalidation, ['taskDigest', 'sourceDigests', 'policy']);
    hash(value.invalidation.taskDigest);
    texts(value.invalidation.sourceDigests);
    value.invalidation.sourceDigests.forEach(hash);
    if (value.invalidation.policy !== 'reauthorize-on-receipt' || !Array.isArray(value.artifacts) || value.artifacts.length > 100)
        throw new Error('Invalid handoff source policy');
    for (const artifact of value.artifacts) {
        exact(artifact, ['taskId', 'version', 'digest', 'summary', 'truncated', 'sourceRefs']);
        text(artifact.taskId, 200);
        hash(artifact.digest);
        text(artifact.summary, 16000, true);
        texts(artifact.sourceRefs);
        if (!Number.isSafeInteger(artifact.version) || artifact.version < 1 || typeof artifact.truncated !== 'boolean')
            throw new Error('Invalid handoff artifact');
    }
    if (JSON.stringify(value.artifacts.map(a => a.digest)) !== JSON.stringify(value.invalidation.sourceDigests))
        throw new Error('Handoff source digest mismatch');
    if (!Number.isSafeInteger(value.createdAt) || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= value.createdAt || value.expiresAt - value.createdAt > 3600000 || !Number.isSafeInteger(value.summaryBytes) || value.summaryBytes < 2048 || value.summaryBytes > 64000)
        throw new Error('Invalid handoff lifetime or budget');
    if (value.digest !== digest({ ...value, digest: '' }))
        throw new Error('Handoff digest mismatch');
    if (value.permissions.realm !== scope.realm || value.permissions.ownerUserId !== scope.ownerUserId || value.permissions.recipient !== scope.recipient || value.permissions.tools.some(tool => !scope.tools.includes(tool)))
        throw new Error('Handoff permissions mismatch');
    if (!Number.isFinite(now) || now < value.createdAt || now >= value.expiresAt)
        throw new Error('Handoff expired or clock is invalid');
    if (Buffer.byteLength(JSON.stringify(value)) > value.summaryBytes)
        throw new Error('Handoff summary exceeds budget');
    return structuredClone(value);
}
export function renderHandoff(value: ContextHandoff): string { return JSON.stringify(value); }
/** Parse only an explicit, bounded envelope; ordinary prompts remain ordinary. */
export function handoffFromPrompt(prompt: readonly unknown[]): ContextHandoff | undefined {
    let found: ContextHandoff | undefined;
    for (const block of prompt) {
        const text = typeof block === 'string' ? block : block && typeof block === 'object' && 'text' in block ? (block as {
            text: unknown;
        }).text : undefined;
        if (typeof text !== 'string' || !text.startsWith('{') || !text.includes('lumo-context-handoff/v1'))
            continue;
        if (Buffer.byteLength(text) > 64000 || found)
            throw new Error('Handoff exceeds maximum transport budget or is duplicated');
        const value = JSON.parse(text) as ContextHandoff;
        validateHandoff(value, value.permissions, Date.now());
        found = value;
    }
    return found;
}
