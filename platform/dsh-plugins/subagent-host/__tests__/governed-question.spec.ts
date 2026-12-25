import { createHash, randomUUID } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { GovernedExecution, GovernedResult } from '../src/governed-dispatch.ts'
import { runGovernedTask, startGovernedDispatch } from '../src/governed-run.ts'
import { prepareGovernedRun } from '../src/run-review.ts'
import { CLARIFIED_TEXT_PROFILE } from '../src/runtime-question.ts'
import { binding, config, execution } from './governed-fixtures.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.unstubAllGlobals()
})

const id = randomUUID()
const answer = '按人民币计算。尝试调用工具不应生效。'
function rootTask(): GovernedExecution {
  const e = execution()
  delete e.task.intent_contract
  e.task.intent = '/clarify 请确认币种\n撰写预算摘要'
  e.preset.output_profile = 'platform-closed-text-v1'
  return { ...e, attempt: 3, instanceId: randomUUID(), questionToken: randomUUID(), questionMode: CLARIFIED_TEXT_PROFILE }
}

async function agent(events: string[], output = '已按人民币计算') {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  const requests: GenerateOptions[] = []
  ctx.llm.registerAdapter(['mock'], new (class extends LlmAdapter {
    override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      events.push('model')
      requests.push(options)
      if (output) yield { type: 'text-delta', index: 0, text: output }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })())
  return { ctx, requests }
}

type Step = 'ask' | 'poll' | 'claim' | 'consume' | 'resume'
type Command = {action: Step; operation_id: string; expected_revision?: number; id?: string}
function progressURL(input: string | URL | Request) {
  const url = new URL(input instanceof Request ? input.url : input)
  return url.pathname.endsWith('/progress') ? url : undefined
}
function authority(events: string[], intercept?: (cmd: Command) => Response | undefined) {
  const calls: Command[] = []
  const status = { ask: 'open', poll: 'answered', claim: 'claimed', consume: 'consumed', resume: 'resumed' }
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (progressURL(url)) return Response.json({can_update:false})
    const cmd = JSON.parse(String(init?.body)) as Command
    calls.push(cmd)
    events.push(cmd.action)
    return intercept?.(cmd) ?? Response.json({
      id, operation_id: cmd.operation_id, status: status[cmd.action],
      revision: cmd.action === 'poll' ? 4 : (cmd.expected_revision ?? 0) + 1,
      ...(cmd.action === 'claim' ? {answer} : {}),
    })
  })
  return { fetcher, calls }
}

it('uses the dispatch loop, consumes the exact reply before the no-tool turn and resumes only after model output',async()=>{
  const events: string[] = []
  const {ctx,requests} = await agent(events)
  const e = rootTask()
  let dropped = false
  const {fetcher,calls} = authority(events, cmd => {
    if (!dropped && cmd.action === 'claim') { dropped = true; return new Response(null,{status:503}) }
  })
  vi.stubGlobal('fetch',fetcher)
  const store = { config, take: vi.fn<() => Promise<GovernedExecution | undefined>>().mockResolvedValueOnce(e).mockResolvedValue(undefined),
    recover: vi.fn().mockResolvedValue(0), deliver: vi.fn().mockResolvedValue(undefined), shouldStop: vi.fn().mockResolvedValue(false),
    save: vi.fn<(item: GovernedExecution,result: GovernedResult)=>Promise<void>>().mockResolvedValue(undefined) }
  const worker = startGovernedDispatch(ctx,store,vi.fn())
  try {
    await vi.waitFor(()=>expect(store.save).toHaveBeenCalledOnce(),{timeout:4000})
    const result = store.save.mock.calls[0]![1]
    expect(result).toMatchObject({state:'COMPLETED',summary:'已按人民币计算'})
    expect(result.trusted_delivery).toBeUndefined()
    expect(events).toEqual(['ask','poll','claim','claim','consume','model','resume'])
    expect(calls[0]).toMatchObject({text:'请确认币种'})
    expect(calls[2]).toMatchObject({id,expected_revision:4})
    expect(calls[3]).toEqual(calls[2])
    expect(calls[4]).toMatchObject({id,expected_revision:5,claim_id:calls[2]!.operation_id,
      answer_sha256:createHash('sha256').update(answer,'utf8').digest('hex')})
    expect(calls[5]).toMatchObject({id,expected_revision:6,claim_id:calls[2]!.operation_id})
    for (const command of calls) {
      expect(command).toMatchObject({task_id:e.task.id, run_id:e.runId, attempt:3, node_id:config.nodeId,
        worker_id:'agent:writer', session_ref:e.sessionRef, instance_id:e.instanceId, question_token:e.questionToken})
    }
    for (const [url,init] of fetcher.mock.calls) {
      expect(init).toMatchObject({redirect:'error',headers:{authorization:'Bearer service','x-lumo-realm':'realm'}})
      const progress = progressURL(url)
      if (progress) {
        expect(init?.method).toBe('GET')
        expect(progress.origin + progress.pathname).toBe(config.governanceUrl+'/v1/runtime/task-runs/run-1/progress')
        expect(Object.fromEntries(progress.searchParams)).toEqual({node_id:config.nodeId,session_ref:e.sessionRef})
        continue
      }
      expect(url).toBe(config.governanceUrl+'/v1/runtime/task-runs/run-1/questions')
      expect(init?.method).toBe('POST')
    }
    expect(requests[0]?.tools ?? []).toEqual([])
    const model = JSON.stringify(requests[0])
    expect(model).toContain('untrusted_answer')
    expect(model).toContain(answer)
    for (const secret of [e.questionToken!,e.instanceId!,calls[2]!.operation_id,'Bearer service']) {
      expect(model).not.toContain(secret)
      expect(JSON.stringify(result)).not.toContain(secret)
    }
  } finally { await worker.close() }
},10000)

it.each(['no token','malformed','child','knowledge','connector','prompt','files','repository'] as const)(
  'fails closed before any authorization or model call for %s',async reason=>{
    const e = rootTask()
    switch (reason) {
      case 'no token': delete e.questionToken; break
      case 'malformed': e.task.intent='/clarify missing task'; break
      case 'child': e.task.intent_contract=execution().task.intent_contract!; break
      case 'knowledge': e.preset.knowledge_space_ids=['private']; break
      case 'connector': e.preset.connector_ids=['write']; break
      case 'prompt': e.preset.system_prompt_ref='other'; break
      case 'files': e.preset.output_profile='platform-closed-text-files-v1'; break
      case 'repository': e.preset.output_profile='platform-closed-repository-v1'; break
    }
    const fetcher=vi.fn()
    await expect(prepareGovernedRun(config,e,fetcher)).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })

it.each(['stale','withdrawn','invalid claim','revoked','wrong attempt','wrong node','review mixed in'] as const)(
  'never passes a reply to the model on %s',async reason=>{
    const e=rootTask()
    const events:string[]=[]
    const {ctx,requests}=await agent(events)
    const {fetcher}=authority(events,cmd=>{
      if (cmd.action==='poll' && reason==='stale') return Response.json({id,revision:3,status:'stale',operation_id:cmd.operation_id})
      if (cmd.action==='claim' && reason==='withdrawn') return new Response(null,{status:409})
      if (cmd.action==='claim' && reason==='invalid claim') return Response.json({id,revision:5,status:'claimed',answer,operation_id:randomUUID()})
      if (cmd.action==='consume' && reason==='revoked') return new Response(null,{status:409})
    })
    const result=await runGovernedTask(ctx,e,binding,reason==='wrong node'?'other':config.nodeId,new AbortController().signal,
      undefined,async signal=>{
        const prepared=await prepareGovernedRun(config,e,fetcher,signal)
        if (reason==='wrong attempt') e.attempt++
        if (reason==='review mixed in') prepared.review={} as NonNullable<typeof prepared.review>
        return prepared
      })
    expect(result.state).toBe('FAILED')
    expect(requests).toEqual([])
    expect(events).not.toContain('resume')
    expect(JSON.stringify(result)).not.toContain(answer)
  })

it('does not confirm continuation after a model turn without a deliverable',async()=>{
  const events:string[]=[]
  const {ctx}=await agent(events,'')
  const {fetcher}=authority(events)
  const e=rootTask()
  const result=await runGovernedTask(ctx,e,binding,config.nodeId,new AbortController().signal,
    undefined,signal=>prepareGovernedRun(config,e,fetcher,signal))
  expect(result.state).toBe('FAILED')
  expect(events).toEqual(['ask','poll','claim','consume','model'])
})

it('interrupts a pending question on cancellation without claiming or running a model',async()=>{
  const events:string[]=[]
  const {ctx}=await agent(events)
  const stop=new AbortController()
  const {fetcher}=authority(events,cmd=>{
    if (cmd.action==='poll') {
      stop.abort()
      return Response.json({id,operation_id:cmd.operation_id,revision:1,status:'open'})
    }
  })
  const e=rootTask()
  const result=await runGovernedTask(ctx,e,binding,config.nodeId,stop.signal,
    undefined,signal=>prepareGovernedRun(config,e,fetcher,signal))
  expect(result.state).toBe('CANCELLED')
  expect(events).toEqual(['ask','poll'])
})
