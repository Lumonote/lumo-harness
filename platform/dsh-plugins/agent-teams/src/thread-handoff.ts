import { redactHandoffText } from './handoff.ts';
import { createHash } from 'node:crypto';
import { renderHandoff, validateHandoff, type ContextHandoff } from '../../../shared/seam-contracts/context-handoff.ts';
import type { ThreadRow, ThreadRound } from './thread.ts';
import type { ThreadRoundAuthorization } from './thread-runner.ts';
export function createThreadHandoff(thread: ThreadRow, round: ThreadRound, prompt: string, authorization: ThreadRoundAuthorization, now: number): string {
    const contract = authorization.taskContract!;
    if (Buffer.byteLength(prompt) > 16000)
        throw new Error('Thread handoff prompt exceeds its explicit summary budget');
    const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const permissions = { realm: thread.realm, ownerUserId: authorization.userId, recipient: thread.id, tools: (authorization.toolActions ?? []).map(a => `${a.connectorId}:${a.operation}@${a.version}`) };
    const value: ContextHandoff = { schema: 'lumo-context-handoff/v1', goal: { taskId: thread.task_id, attempt: round.attempt, objective: redactHandoffText(contract.objective), acceptance: redactHandoffText(contract.acceptance), description: redactHandoffText(prompt) }, decisions: contract.constraints.map(redactHandoffText), unfinished: [thread.task_id], artifacts: [], permissions, sources: [`governance:task:${thread.task_id}`, `session:${thread.coordinator_session_ref}`], createdAt: now, expiresAt: now + 600000, summaryBytes: 64000, invalidation: { taskDigest: digest(contract), sourceDigests: [], policy: 'reauthorize-on-receipt' }, digest: '' };
    value.digest = digest(value);
    validateHandoff(value, permissions, now);
    return renderHandoff(value);
}
