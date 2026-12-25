import type { Context } from '@deepseek-ai/cordis';
import type { AgentHandle } from '@deepseek-ai/dsh-agent';
import { foldConsumedWork } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { finalAssistantOutput } from '@deepseek-ai/dsh-subagent';
import type { SessionMeterScope } from '../../../shared/seam-contracts/meter-attribution.ts';
import { qualityTracePrefix, type QualityMeterEvidence } from '../../../shared/seam-contracts/quality-evidence.ts';
import type { Json } from '../eval/schema.ts';
import type { QualityMember, QualitySessionReceipt } from './quality-types.ts';
export interface QualityRuntime {
    ctx: Context;
    realm: string;
    userId: string;
    projectId: string;
    timeoutMs: number;
    meterScope: SessionMeterScope;
    meterEvidence: QualityMeterEvidence;
    authorize(member?: QualityMember): Promise<void>;
}
export async function runQualitySession(runtime: QualityRuntime, member: QualityMember, sessionRef: string, prompt: string, signal: AbortSignal, onStarted?: (receipt: QualitySessionReceipt) => Promise<void>): Promise<QualitySessionReceipt> {
    await runtime.authorize(member);
    const persistence = runtime.ctx.get('sessionPersistence');
    if (!persistence)
        throw new Error('Quality collection requires durable Session persistence');
    const revoked = new AbortController();
    const active = AbortSignal.any([signal, revoked.signal, AbortSignal.timeout(runtime.timeoutMs)]);
    active.throwIfAborted();
    const traceId = `${qualityTracePrefix(runtime.realm, runtime.userId, runtime.projectId)}${sessionRef}`;
    const receipt: QualitySessionReceipt = { sessionRef, traceId, role: member.role, provider: member.provider, model: member.model,
        startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), output: '', completed: false, events: [], meter: { complete: false, microusd: null, refs: [] } };
    const release = runtime.meterScope.bind(sessionRef, { context: { userId: runtime.userId, projectId: runtime.projectId, agentId: member.presetId, componentId: 'agent-teams', feature: 'quality' }, traceId });
    let handle: AgentHandle | undefined;
    let checking: Promise<void> | undefined;
    const poll = setInterval(() => { if (!checking)
        checking = runtime.authorize(member).catch(error => { revoked.abort(error); }).finally(() => { checking = undefined; }); }, 1000);
    poll.unref();
    let detached: (() => void) | undefined;
    try {
        handle = await runtime.ctx.agents.create({ sessionId: SessionId(sessionRef), signal: active, agentOptions: { provider: member.provider, model: member.model, maxTokens: 4096 },
            setup(ctx) {
                ctx.on('llm/stream', async function* (_stream, next) { await runtime.authorize(member); active.throwIfAborted(); yield* next(); });
                ctx.tools.restrict({ allow: [] });
                ctx.tools.guard(() => 'Quality collection does not grant tools');
                ctx.systemPrompt.context({ name: 'quality:role', order: 120, text: member.systemPrompt });
                for (const skill of member.skills)
                    ctx.systemPrompt.context({ name: `quality:skill:${skill.id}`, order: 125, text: skill.content });
            } });
        const cancel = () => handle?.agent.cancel({ kind: 'parent' });
        active.addEventListener('abort', cancel, { once: true });
        detached = () => active.removeEventListener('abort', cancel);
        await runtime.authorize(member);
        active.throwIfAborted();
        handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }));
        await onStarted?.(receipt);
        await handle.agent.whenIdle();
        const events = handle.agent.session.snapshotEvents();
        receipt.events = JSON.parse(JSON.stringify(events)) as Json;
        receipt.output = (finalAssistantOutput(events) ?? []).flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
        receipt.completed = !active.aborted && foldConsumedWork(events).end?.data.reason.kind === 'completed' && !!receipt.output.trim();
        await runtime.authorize(member);
    }
    catch {
        receipt.completed = false;
    }
    finally {
        clearInterval(poll);
        await checking;
        if (active.aborted) receipt.completed = false;
        detached?.();
        try {
            await handle?.dispose();
        }
        catch {
            receipt.completed = false;
        }
        try {
            await release();
        }
        catch {
            receipt.completed = false;
        }
    }
    receipt.finishedAt = new Date().toISOString();
    try {
        receipt.meter = await runtime.meterEvidence.read({ realm: runtime.realm, userId: runtime.userId, projectId: runtime.projectId, sessionRef, traceId });
    }
    catch {
        receipt.completed = false;
    }
    if (active.aborted) receipt.completed = false;
    return receipt;
}
