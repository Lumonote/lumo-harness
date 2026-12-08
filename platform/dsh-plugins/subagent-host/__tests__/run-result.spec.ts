import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { runChild, type ResultDelivery, type RunRegistry } from '../src/run.ts'
import type { StartChildRequest } from '../../../shared/seam-contracts/subagent-host.ts'

const request: StartChildRequest = {
  childId: 'child', realm: 'realm', prompt: [{ type: 'text', text: 'produce the result' }],
  descriptor: { version: 2, mode: 'one-shot', provider: 'spawn', label: 'task' },
  parent: { sessionId: 'parent', delegationDepth: 0, provider: 'mock', model: 'mock' },
  callbackUrl: 'http://parent.invalid/subagent/result/child/0123456789abcdef',
}
const contexts: Context[] = []
afterEach(async () => { for (const ctx of contexts.splice(0)) await ctx.fiber.dispose() })

async function context(onGeneration: () => void = () => {}) {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], new (class extends LlmAdapter {
    override async *stream(): AsyncIterable<StreamChunk> {
      onGeneration()
      yield { type: 'text-delta', index: 0, text: 'verified output' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })())
  return ctx
}

describe('child execution result persistence', () => {
  it.each(['registration', 'creation', 'guard'] as const)('does not run a first turn cancelled during %s', async phase => {
    const generate = vi.fn(), ctx = await context(generate), runs: RunRegistry = new Map()
    const persist = vi.fn(async () => {}), delivery = vi.fn<ResultDelivery>().mockResolvedValue(undefined)
    let cancel!: () => Promise<void>
    Object.defineProperty(ctx, 'jobControlRuntime', { value: {
      register: async (_ref: unknown, _snapshot: unknown, action: () => Promise<void>) => {
        cancel = action
        if (phase === 'registration') await cancel()
        return { sessionRef: 'parent', node: 'node', jobId: 'child' }
      }, settle: vi.fn(),
    } })
    if (phase === 'creation') ctx.on('agent/created', async () => { await cancel() })
    await runChild(ctx, request, runs, delivery, async () => { if (phase === 'guard') await cancel() }, { persistCancel: persist })
    expect(generate).not.toHaveBeenCalled()
    expect(persist).toHaveBeenCalledTimes(1)
    expect(delivery).toHaveBeenCalledExactlyOnceWith(request, { runId: 'child', ok: true, output: [], stopReason: 'aborted' })
    expect(runs.size).toBe(0)
  })

  it('latches cancellation immediately even while its durable write fails and retries', async () => {
    const generate = vi.fn(), ctx = await context(generate), delivery = vi.fn<ResultDelivery>().mockResolvedValue(undefined)
    const persist = vi.fn().mockRejectedValueOnce(new Error('database unavailable')).mockResolvedValue(undefined)
    Object.defineProperty(ctx, 'jobControlRuntime', { value: {
      register: async (_ref: unknown, _snapshot: unknown, cancel: () => Promise<void>) => {
        await expect(cancel()).rejects.toThrow('database unavailable')
        await cancel()
        return { sessionRef: 'parent', node: 'node', jobId: 'child' }
      }, settle: vi.fn(),
    } })
    await runChild(ctx, request, new Map(), delivery, undefined, { persistCancel: persist })
    expect(generate).not.toHaveBeenCalled()
    expect(persist).toHaveBeenCalledTimes(2)
    expect(delivery.mock.calls[0]?.[1]).toMatchObject({ stopReason: 'aborted' })
  })

  it('publishes one successful result using the DSH execution path', async () => {
    const ctx = await context()
    const delivery = vi.fn<ResultDelivery>().mockResolvedValue(undefined)
    const runs: RunRegistry = new Map()
    await runChild(ctx, request, runs, delivery)
    expect(delivery).toHaveBeenCalledTimes(1)
    expect(delivery.mock.calls[0]?.[1]).toMatchObject({ runId: 'child', ok: true, stopReason: 'completed',
      output: [{ type: 'text', text: 'verified output' }] })
    expect(runs.size).toBe(0)
  })

  it('does not turn a persistence failure into a second execution result', async () => {
    const ctx = await context()
    const delivery = vi.fn<ResultDelivery>().mockRejectedValue(new Error('database offline'))
    const runs: RunRegistry = new Map()
    await expect(runChild(ctx, request, runs, delivery)).rejects.toThrow('database offline')
    expect(delivery).toHaveBeenCalledTimes(1)
    expect(delivery.mock.calls[0]?.[1]).toMatchObject({ ok: true, stopReason: 'completed' })
    expect(runs.size).toBe(0)
  })

  it('keeps a successful result when the job-control projection fails', async () => {
    const ctx = await context()
    Object.defineProperty(ctx, 'jobControlRuntime', { value: {
      register: vi.fn().mockResolvedValue({ sessionRef: 'parent', node: 'node', jobId: 'child' }),
      settle: vi.fn().mockRejectedValue(new Error('job projection offline')),
    } })
    const delivery = vi.fn<ResultDelivery>().mockResolvedValue(undefined)
    await runChild(ctx, request, new Map(), delivery)
    expect(delivery.mock.calls[0]?.[1]).toMatchObject({ ok: true, stopReason: 'completed' })
  })

  it('reports registration failure and releases the run entry', async () => {
    const create = vi.fn()
    const ctx = { agents: { create }, logger: { error: vi.fn(), warn: vi.fn() },
      jobControlRuntime: { register: vi.fn().mockRejectedValue(new Error('offline')) },
    } as unknown as Context
    const delivery = vi.fn<ResultDelivery>().mockResolvedValue(undefined)
    const runs: RunRegistry = new Map()
    await runChild(ctx, request, runs, delivery)
    expect(create).not.toHaveBeenCalled()
    expect(delivery.mock.calls[0]?.[1]).toMatchObject({ runId: 'child', ok: false, code: 'internal' })
    expect(runs.size).toBe(0)
  })
})

it('reauthorizes handoff owner and expiry before model input and excludes ambient prompt content',async()=>{
  const {createTeamHandoff}=await import('../../agent-teams/src/handoff.ts')
  const {createTeam,addMember,addTasks}=await import('../../agent-teams/src/model.ts')
  const {SessionMeterRegistry}=await import('../../../shared/seam-contracts/meter-attribution.ts')
  const team={...addTasks(addMember(createTeam({id:'team',name:'team',topology:'pipeline',captainSessionId:'parent',now:Date.now()}),{name:'worker',provider:'lumo-remote'},Date.now()),[{subject:'Finish',acceptance:'Verified output'}],Date.now()).team,realm:'realm',ownerUserId:'owner'}
  team.tasks[0]!.attempt=1
  const handoff=createTeamHandoff(team,'t1',team.members[0]!,Date.now())
  const ctx=await context(),scopes=new SessionMeterRegistry(),seen:unknown[]=[]
  ctx.provide('meteringScope' as never,{resolve:scopes.resolve.bind(scopes),adopt:async()=>scopes.bind('child',{context:{userId:'owner',projectId:'project',agentId:'preset',componentId:'test',feature:'test'},traceId:'run'})} as never)
  ctx.llm.registerAdapter(['handoff-mock'],new(class extends LlmAdapter{override async *stream(options:unknown):AsyncIterable<StreamChunk>{seen.push(options);yield{type:'text-delta',index:0,text:'done'};yield{type:'finish',reason:{kind:'stop'}}}})())
  const delivery=vi.fn<ResultDelivery>().mockResolvedValue(undefined)
  await runChild(ctx,{...request,parent:{...request.parent,provider:'handoff-mock'},handoff,meteringDelegation:{id:'opaque'},prompt:[{type:'text',text:'AMBIENT_CREDENTIAL_DATA'}]},new Map(),delivery)
  expect(seen).toHaveLength(1);expect(JSON.stringify(seen)).not.toContain('AMBIENT_CREDENTIAL_DATA')
  expect(JSON.stringify(seen)).toContain('Verified output')
  expect(delivery.mock.calls[0]?.[1]).toMatchObject({ok:true,stopReason:'completed'})
  const expired={...handoff,expiresAt:Date.now()-1};const invalid=vi.fn<ResultDelivery>().mockResolvedValue(undefined)
  await runChild(ctx,{...request,childId:'expired',handoff:expired,meteringDelegation:{id:'bad'}},new Map(),invalid)
  expect(seen).toHaveLength(1);expect(invalid.mock.calls[0]?.[1]).toMatchObject({ok:false})
})

it('routes adapters through the admission guard, resolved workspace and cancellation signal', async () => {
  const ctx = await context(), runs: RunRegistry = new Map(), delivery = vi.fn<ResultDelivery>().mockResolvedValue(undefined)
  const order: string[] = []
  ctx.provide('adapterExecution' as never, { run: async ({ cwd, signal }: { cwd: string; signal: AbortSignal }) => {
    order.push('execute'); expect(cwd).toBe('/approved/worktree'); expect(signal.aborted).toBe(false)
    runs.get('realm::child')!.cancel()
    expect(signal.aborted).toBe(true)
    return { runId: 'child', ok: true, output: [], stopReason: 'aborted' }
  } } as never)
  const lease = { id: 'lease', realm: 'realm', taskId: 'child', path: '/approved/worktree', branch: 'task', revision: 'a'.repeat(40) }
  const release = vi.fn(async () => ({ status: 'removed', path: lease.path }))
  ctx.provide('worktreeLease', { acquire: async () => lease, release } as never)
  await runChild(ctx, { ...request, adapterId: 'cli', isolation: 'worktree', project: { projectId: 'p', repository: 'o/r', revision: 'a'.repeat(40) } }, runs, delivery, async () => { order.push('guard') }, { resolveWorkspace: async () => '/approved/root' })
  expect(order).toEqual(['guard', 'execute']); expect(release).toHaveBeenCalledExactlyOnceWith(lease)
  expect(delivery.mock.calls[0]?.[1]).toMatchObject({ ok: true, stopReason: 'aborted' })
  expect(ctx.agents.get('child' as never)).toBeUndefined(); expect(runs.size).toBe(0)
})
it('fences a cancelled adapter before dispatch and still releases its worktree', async () => {
  const ctx = await context(), runs: RunRegistry = new Map(), delivery = vi.fn<ResultDelivery>().mockResolvedValue(undefined), execute = vi.fn()
  ctx.provide('adapterExecution' as never, { run: execute } as never)
  await runChild(ctx, { ...request, adapterId: 'cli' }, runs, delivery, async () => { runs.get('realm::child')!.cancel() }, { resolveWorkspace: async () => '/approved/root' })
  expect(execute).not.toHaveBeenCalled(); expect(delivery.mock.calls[0]?.[1]).toMatchObject({ ok: true, stopReason: 'aborted' })
})
