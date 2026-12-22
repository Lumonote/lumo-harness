import type { SessionMeterScope } from '../../../shared/seam-contracts/meter-attribution.ts'
import { ThreadRoundExecutionError, threadRoundRunId } from './thread-runner.ts';
import { createThreadCommandManagement, validMeterSession } from './thread-command-management.ts';
import type { ThreadRoundRunner } from './threads.ts';
import type { ThreadRegistryLike } from './thread-registry.ts';
import type { ThreadRow } from './thread.ts';
type Input = Parameters<ThreadRoundRunner['start']>[0];
function snapshotInput(input: Input): Input { return { ...input, thread: structuredClone(input.thread), round: { ...input.round } }; }
export interface ThreadCommand {
    metering_delegation?: string;
    meter_session_ref?: string;
    authorization_expires_at?: string;
    waiting_reason?: string;
    id: string;
    realm: string;
    thread_id: string;
    owner_user_id: string;
    node_id: string;
    coordinator_session_ref: string;
    task_id: string;
    attempt: number;
    prompt: string;
    state: 'waiting' | 'pending' | 'claimed' | 'completed' | 'failed' | 'expired';
    wake_key: string;
    wake_deadline?: string;
    event_id: string;
    run_id: string;
    summary: string;
    claim_token?: string;
}
export interface ThreadDispatchOptions {
    baseUrl: string;
    token: string;
    realm: string;
    userId: string;
    nodeId: string;
    projectId?: string;
    liveParent?(session: string): unknown;
    registry: ThreadRegistryLike;
    local: ThreadRoundRunner;
    authorize(input: Input): Promise<unknown>;
    meterScope?: SessionMeterScope;
    fetch?: typeof fetch;
    pollMs?: number;
    warn?: (error: unknown) => void;
}
/** Private object identity is the capability, never a wire parent.id. */
export function createThreadDispatch(options: ThreadDispatchOptions) {
    const parents = new WeakMap<object, ThreadCommand>();
    const fetcher = options.fetch ?? fetch;
    const pollMs = options.pollMs ?? 1000;
    if (![options.token, options.realm, options.userId, options.nodeId].every(v => v.trim()) || pollMs < 10)
        throw new Error('Thread dispatch requires authenticated node identity');
    const call = async (path: string, body?: unknown, allowMissing=false): Promise<unknown> => {
        const response = await fetcher(`${options.baseUrl.replace(/\/+$/u, '')}${path}`, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), headers: { authorization: `Bearer ${options.token}`, 'x-lumo-realm': options.realm, 'x-lumo-user': options.userId, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        if (allowMissing && response.status===404) return undefined;
        if (!response.ok) {
            if (path.startsWith('/thread-command-attention') || path.endsWith('/reauthorize')) {
                if (response.status === 401 || response.status === 403) throw new Error('Thread command access denied');
                if (response.status === 409 || (response.status === 404 && path.startsWith('/thread-command-attention/'))) {
                    throw new Error('Thread command authorization changed');
                }
            }
            throw new Error(`Thread mailbox refused: HTTP ${response.status}`);
        }
        const reader = response.body?.getReader();
        if (!reader)
            throw new Error('Thread mailbox returned an empty response');
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
            for (;;) {
                const part = await reader.read();
                if (part.done)
                    break;
                bytes += part.value.byteLength;
                if (bytes > 384 * 1024)
                    throw new Error('Thread mailbox response exceeds bound');
                chunks.push(part.value);
            }
        }
        finally {
            await reader.cancel().catch(() => { });
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    };
    function parse(raw: unknown): ThreadCommand {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
            throw new Error('Invalid Thread command');
        const c = raw as ThreadCommand;
        if (c.realm !== options.realm || c.owner_user_id !== options.userId || ![c.id, c.thread_id, c.node_id, c.coordinator_session_ref, c.task_id].every(v => typeof v === 'string' && v.trim()) || !Number.isSafeInteger(c.attempt) || c.attempt < 1 || typeof c.prompt !== 'string' || Buffer.byteLength(c.prompt) > 256000 || !['waiting', 'pending', 'claimed', 'completed', 'failed', 'expired'].includes(c.state) || typeof c.summary !== 'string')
            throw new Error('Thread mailbox identity mismatch');
        return c;
    }
    const path = (id: string) => `/thread-commands/${encodeURIComponent(id)}`;
    function sameCommand(expected: ThreadCommand, actual: ThreadCommand): boolean {
        return expected.id === actual.id && expected.thread_id === actual.thread_id &&
            expected.node_id === actual.node_id && expected.coordinator_session_ref === actual.coordinator_session_ref &&
            expected.task_id === actual.task_id && expected.attempt === actual.attempt && expected.prompt === actual.prompt;
    }
    // A transport exception cannot change a durable outcome. GET reconciles the
    // saved round on the server. Retry the identical write at most once, only
    // if the same command is still claimed. Never take over execution.
    async function publish(c: ThreadCommand, state: 'completed' | 'failed', summary: string) {
        const result = { node_id: options.nodeId, claim_token: c.claim_token, state, run_id: c.id, summary };
        const matches = (saved: ThreadCommand) => sameCommand(c, saved) &&
            saved.state === state && saved.run_id === c.id && saved.summary === summary;
        const submit = async () => {
            const saved = parse(await call(`${path(c.id)}/finish`, result));
            if (!matches(saved)) throw new Error('Thread mailbox acknowledged a different receipt');
        };
        try {
            await submit();
        } catch (error) {
            options.warn?.(error);
            const current = parse(await call(path(c.id)));
            if (!sameCommand(c, current)) throw new Error('Thread receipt reconciliation identity mismatch');
            if (matches(current)) return;
            if (current.state !== 'claimed') throw new Error('Thread receipt requires investigation');
            if (!stop.signal.aborted) await submit();
        }
    }
    async function enqueue(input: Input, wake?: {
        key: string;
        deadline: string;
    }): Promise<ThreadCommand> {
        input = snapshotInput(input);
        wake = wake ? { ...wake } : undefined;
        input.signal.throwIfAborted();
        await options.authorize(input);
        input.signal.throwIfAborted();
        const id=threadRoundRunId(input.thread.id,input.round,options.realm);
        let metering: Partial<ThreadCommand>={};
        if (options.meterScope) {
            const existing = await call(path(id), undefined, true);
            if (existing) {
                const old = parse(existing);
                if (old.id !== id || old.thread_id !== input.thread.id || old.prompt !== input.prompt ||
                    old.node_id !== input.thread.node_id || old.coordinator_session_ref !== input.thread.coordinator_session_ref ||
                    old.task_id !== input.round.task_id || old.attempt !== input.round.attempt || old.wake_key !== (wake?.key ?? '') ||
                    (wake && Date.parse(wake.deadline) !== Date.parse(old.wake_deadline ?? ''))) {
                    throw new Error('Thread command differs from requested round');
                }
                return old;
            }
            input.signal.throwIfAborted();
            const meterSession = `thread-authority-${id}`;
            const scope = options.meterScope;
            const grant = scope.delegatePending
                ? await scope.delegatePending(options.realm, input.thread.coordinator_session_ref, meterSession)
                : await scope.delegate?.(options.realm, input.thread.coordinator_session_ref, meterSession);
            if (!grant) throw new Error('Thread requires delegated parent meter authority');
            metering = { metering_delegation: grant.id, meter_session_ref: meterSession };
            if ('expiresAt' in grant && typeof grant.expiresAt === 'string') metering.authorization_expires_at = grant.expiresAt;
        }
        input.signal.throwIfAborted();
        const c = parse(await call(`/threads/${encodeURIComponent(input.thread.id)}/commands`, { id: threadRoundRunId(input.thread.id, input.round, options.realm), node_id: input.thread.node_id, coordinator_session_ref: input.thread.coordinator_session_ref, task_id: input.thread.task_id, attempt: input.round.attempt, prompt: input.prompt,...metering, ...wake ? { wake_key: wake.key, wake_deadline: wake.deadline } : {} }));
        if (c.id !== id || c.thread_id !== input.thread.id || c.node_id !== input.thread.node_id || c.task_id !== input.round.task_id || c.coordinator_session_ref !== input.thread.coordinator_session_ref || c.attempt !== input.round.attempt || c.prompt !== input.prompt)
            throw new Error('Thread mailbox command differs from submitted round');
        return c;
    }
    let closing = false;
    let busy: Promise<void> | undefined;
    const stop = new AbortController();
    const active = new Map<string, AbortController>();
    async function tick() {
        if (closing || busy)
            return;
        busy = (async () => {
            const raw = await call('/thread-commands/claim', { node_id: options.nodeId }) as {
                command?: unknown;
            };
            if (!raw.command)
                return;
            const c = parse(raw.command);
            if (c.node_id !== options.nodeId || c.state !== 'claimed' || !c.claim_token || !/^[a-f0-9]{64}$/u.test(c.claim_token)
                || c.id !== threadRoundRunId(c.thread_id, {task_id: c.task_id, attempt: c.attempt}, c.realm))
                throw new Error('Invalid fixed-node Thread claim');
            const thread = await options.registry.get(c.thread_id);
            if (!thread || thread.id !== c.thread_id || thread.realm !== c.realm || thread.task_id !== c.task_id || thread.node_id !== c.node_id || thread.coordinator_session_ref !== c.coordinator_session_ref)
                throw new Error('Claim no longer matches its registered Thread');
            const parent = {};
            parents.set(parent, c);
            const controller = new AbortController();
            active.set(c.id, controller);
            let releaseMeter:(()=>Promise<void>)|undefined;
            try {
                if (options.meterScope) {
                    if (!c.metering_delegation || !validMeterSession(c.id, c.meter_session_ref) || !options.meterScope.adopt) {
                        throw new Error('Thread command lacks trusted metering delegation');
                    }
                    try {
                        releaseMeter = await options.meterScope.adopt({id: c.metering_delegation}, options.realm, c.coordinator_session_ref, c.meter_session_ref);
                    } catch (error) {
                        // No runner invocation yet. Quarantine instead of manufacturing a failed round.
                        await call(`${path(c.id)}/hold`, { node_id: c.node_id, claim_token: c.claim_token });
                        throw error;
                    }
                }
                let result: Awaited<ReturnType<ThreadRoundRunner['start']>>;
                try {
                    result = await options.local.start({ thread, round: { task_id: c.task_id, attempt: c.attempt }, prompt: c.prompt, parent, signal: AbortSignal.any([stop.signal, controller.signal]) });
                } catch (error) {
                    if (!(error instanceof ThreadRoundExecutionError)) throw error;
                    const receipt = error.receipt;
                    if (receipt.runId !== c.id || receipt.cleanupPending ||
                        (receipt.state !== 'failed' && receipt.state !== 'cancelled')) throw error;
                    await publish(c, 'failed', receipt.summary);
                    return;
                }
                if (result.runId !== c.id) throw new Error('Thread runner returned a different round');
                await publish(c, 'completed', result.summary ?? '');
            }
            finally {
                try{await releaseMeter?.()}finally{parents.delete(parent);active.delete(c.id)}
            }
        })().catch(error => options.warn?.(error)).finally(() => { busy = undefined; });
        await busy;
    }
    return {
        ...createThreadCommandManagement(options, call, parse),
        /** Called only by the local control adapter, in addition to current governance. */
        authorizeClaim(input: Input): boolean {
            const c = input.parent && typeof input.parent === 'object' ? parents.get(input.parent) : undefined;
            return !!c && c.thread_id === input.thread.id && c.node_id === input.thread.node_id && c.task_id === input.round.task_id && c.attempt === input.round.attempt && c.prompt === input.prompt;
        },
        async budgetScope(input:Input):Promise<string|undefined>{
            const c=input.parent&&typeof input.parent==='object'?parents.get(input.parent):undefined;
            if(!c)return undefined;
            const authority=options.meterScope?.capture?.(c.meter_session_ref??'');
            await authority?.assertCurrent();
            if(!authority?.attribution||authority.attribution.context.userId!==options.userId||authority.attribution.context.projectId!==input.thread.project_id||!authority.attribution.budgetScopeRef)throw new Error('Thread delegated budget authority mismatch');
            return authority.attribution.budgetScopeRef;
        },
        runner: { canStart: () => true, async start(request: Input) {
                const input = snapshotInput(request);
                let c = await enqueue(input);
                while (!['completed', 'failed', 'expired'].includes(c.state)) {
                    input.signal.throwIfAborted();
                    if (c.waiting_reason === 'waiting_authorization') {
                        throw new Error(`Thread command ${c.id} 等待负责人重新授权，尚未执行。请在待核查清单中处理。`);
                    }
                    await new Promise<void>((resolve, reject) => { const timer = setTimeout(done, pollMs); function done() { input.signal.removeEventListener('abort', abort); resolve(); } function abort() { clearTimeout(timer); reject(input.signal.reason); } input.signal.addEventListener('abort', abort, { once: true }); });
                    const current = parse(await call(path(c.id)));
                    if (!sameCommand(c, current)) throw new Error('Thread command identity changed while waiting');
                    c = current;
                }
                if (c.state !== 'completed')
                    throw new Error(`Thread command ${c.id}: ${c.state}`);
                const expected = threadRoundRunId(input.thread.id, input.round, options.realm);
                if (c.run_id !== expected)
                    throw new Error('Thread result run identity mismatch');
                return { runId: c.run_id, summary: c.summary };
            } } satisfies ThreadRoundRunner,
        async schedule(input: Input, wake: {
            key: string;
            deadline: string;
        }) { return enqueue(input, wake); },
        async wake(id: string, key: string, eventId: string) { return parse(await call(`${path(id)}/wake`, { wake_key: key, event_id: eventId })); },
        tick,
        start() { const timer = setInterval(() => void tick(), pollMs); timer.unref(); void tick(); return () => clearInterval(timer); },
        async close() { closing = true; stop.abort(); for (const c of active.values())
            c.abort(); await busy; },
    };
}
