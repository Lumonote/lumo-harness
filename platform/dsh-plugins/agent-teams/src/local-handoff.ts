import { randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import { foldConsumedWork } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { finalAssistantOutput } from '@deepseek-ai/dsh-subagent';
import { validateHandoff, renderHandoff, type ContextHandoff } from '../../../shared/seam-contracts/context-handoff.ts';
import type { SessionMeterScope } from '../../../shared/seam-contracts/meter-attribution.ts';
import type { MemberRun, MemberStartRequest } from './roster.ts';
/** Local handoff has the same fresh-session, no-tool boundary as the remote host. */
export async function startLocalHandoff(ctx: Context, request: MemberStartRequest, handoff: ContextHandoff): Promise<MemberRun> {
    const parent = request.parent as {
        id?: string;
        session?: {
            header?: {
                cwd?: string;
            };
        };
        options?: Record<string, unknown>;
        model?: {
            current(): unknown;
        };
    };
    if (!parent.id || ctx.agents.get(SessionId(parent.id)) !== request.parent)
        throw new Error('Handoff requires a current live parent Agent');
    const scopes = ctx.get('meteringScope') as SessionMeterScope | undefined;
    const authority = scopes?.capture?.(parent.id);
    if (!authority?.attribution)
        throw new Error('Handoff requires trusted parent authority');
    const check = async () => { await authority.assertCurrent(); validateHandoff(handoff, { ...handoff.permissions, ownerUserId: authority.attribution!.context.userId, tools: [] }, Date.now()); request.signal.throwIfAborted(); };
    await check();
    const id = randomUUID(), release = scopes!.bind(id, authority.attribution);
    let handle: Awaited<ReturnType<Context['agents']['create']>>;
    try {
        handle = await ctx.agents.create({ sessionId: SessionId(id), signal: request.signal, meta: { parentSession: SessionId(parent.id), origin: 'subagent', ...(parent.session?.header?.cwd ? { cwd: parent.session.header.cwd } : {}) },
            agentOptions: { ...parent.options, ...parent.model?.current() as object, ...request.agentOptions as object }, setup(childCtx) { childCtx.tools.restrict({ allow: [] }); childCtx.tools.guard(() => 'Handoff grants no tool authority'); childCtx.on('llm/stream', async function* (options, next) { await check(); yield* next(); }); } });
    }
    catch (error) {
        await release();
        throw error;
    }
    let closed: Promise<void> | undefined;
    const dispose = () => closed ??= (async () => { handle.agent.cancel({ kind: 'parent' }); try {
        await handle.dispose();
    }
    finally {
        await release();
    } })();
    const cancel = () => handle.agent.cancel({ kind: 'parent' });
    request.signal.addEventListener('abort', cancel, { once: true });
    const result = (async () => { try {
        await check();
        handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: renderHandoff(handoff) }], source: { kind: 'user' } }));
        await handle.agent.whenIdle();
        const events = handle.agent.session.snapshotEvents();
        return { output: finalAssistantOutput(events) ?? [], stopReason: foldConsumedWork(events).end?.data.reason.kind === 'completed' ? 'completed' : request.signal.aborted ? 'aborted' : 'error' };
    }
    finally {
        request.signal.removeEventListener('abort', cancel);
        await dispose();
    } })();
    void result.catch(() => { });
    return { id, result, dispose };
}
