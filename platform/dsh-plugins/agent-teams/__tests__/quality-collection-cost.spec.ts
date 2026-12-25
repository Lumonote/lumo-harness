import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionMeterRegistry } from '../../../shared/seam-contracts/meter-attribution.ts'
import { AgentTeamsQuality } from '../src/quality.ts'
import { QualityStore } from '../src/quality-store.ts'
import { parseSuite } from '../eval/schema.ts'

it.each(['worker-empty','reviewer-empty','cancelled','unknown-cost','reviewer-unknown-cost','completed-partial'] as const)('counts started %s trial and excludes unstarted work from metrics', async (scenario) => {
 const root = await mkdtemp(join(tmpdir(), 'lumo-quality-cost-')), ctx = new Context()
 let quality: AgentTeamsQuality | undefined
 try {
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  let calls = 0
  const controller = new AbortController()
  ctx.llm.registerAdapter(['quality-cost'], new (class extends LlmAdapter {
   override async *stream(): AsyncIterable<StreamChunk> {
    const text = ['{"answer":"ok"}', '{"decision":"approve","reason":"ok"}', (scenario==='reviewer-empty'||scenario==='reviewer-unknown-cost'||scenario==='completed-partial')?'\{"answer":"ok"\}':'', scenario==='completed-partial'?'{"decision":"approve","reason":"ok"}':''][calls++] ?? ''
    if(text) yield { type:'text-delta', index:0, text }
    if(calls===3 && scenario==='cancelled')controller.abort()
    yield { type:'finish', reason:{kind:'stop'} }
   }
  })())
  const records = new Map<string, unknown>()
  const facet = { kv: { open: async () => ({
   getRecord: async (table:string,key:string) => structuredClone(records.get(`${table}:${key}`)),
   compareAndSetRecord: async (table:string,key:string,previous:unknown,next:unknown) => { const k=`${table}:${key}`; if(JSON.stringify(records.get(k))!==JSON.stringify(previous))return false; records.set(k,structuredClone(next));return true },
   loadAll: async()=>({tables:{collections:Object.fromEntries([...records].filter(([key])=>key.startsWith('collections:')).map(([key,value])=>[key.slice(12),value]))},global:null}),
   putRecord:async()=>{},deleteRecord:async()=>{},close:async()=>{},
  }) } }
  const suite=parseSuite({schema_version:'lumo-team-quality-suite/v1',id:'cost',revision:1,cases:(scenario==='completed-partial'?['first','second']:['first','second','unstarted']).map(id=>({id,title:id,category:'business',topology:'pipeline',task:'Return known answer',context:[{id:'source',text:'ok'}],output_contract:'JSON answer',expected:{answer:'ok'}}))})
  let metered=0
  const runtime={ctx,realm:'r',userId:'u',projectId:'p',timeoutMs:2000,meterScope:new SessionMeterRegistry(),meterEvidence:{read:async({sessionRef}:{sessionRef:string})=>{metered++;const known=!(scenario==='unknown-cost'&&metered===3||(scenario==='reviewer-unknown-cost'||scenario==='completed-partial')&&metered===4);return {complete:known,microusd:known?5:null,refs:[`test-only:meter:${sessionRef}`]}}},authorize:async()=>{}}
  quality=new AgentTeamsQuality({runtime:()=>runtime,store:new QualityStore(()=>facet,{realm:'r',userId:'u',projectId:'p'}),scope:{realm:'r',ownerUserId:'u',projectId:'p'},available:()=>true,suites:[suite],configurations:[{id:'pipeline',topology:'pipeline',members:['worker','reviewer'].map(role=>({role,provider:'quality-cost',model:'quality-cost',presetId:role,presetRevision:1,systemPrompt:role,skills:[]}))}]})
  const input={id:'11111111-1111-4111-8111-111111111111',suiteId:'cost',configurationId:'pipeline',repetitions:1,signal:controller.signal}
  const collection=await quality.collect(input), report=await quality.report(input.id)
  const count=(scenario==='reviewer-empty'||scenario==='reviewer-unknown-cost'||scenario==='completed-partial')?4:3
  expect(collection.state).toBe(scenario==='cancelled'?'cancelled':scenario==='completed-partial'?'completed':'failed')
  expect(collection.sessions).toHaveLength(count)
  expect(calls).toBe(count)
  expect(report.metrics.groups[0]?.metrics.tasks.trials).toBe(2)
  expect(report.metrics.groups[0]?.metrics.tasks.success_rate_observed).toBe(scenario==='completed-partial'?1:0.5)
  expect(report.metrics.groups[0]?.metrics.cost.total_microusd).toBe((scenario.includes('unknown-cost')||scenario==='completed-partial')?null:5*count)
  expect(report.metrics.groups[0]?.metrics.cost.total_known_microusd).toBe((scenario.includes('unknown-cost')||scenario==='completed-partial')?5*(count-1):5*count)
  expect(report.metrics.groups[0]?.metrics.coverage.missing_case_ids).toEqual(scenario==='completed-partial'?[]:['unstarted'])
  expect(collection.results.runs.find(r=>r.case_id==='second')?.execution.state).toBe(scenario==='cancelled'?'cancelled':scenario==='completed-partial'?'completed':'failed')
  if((scenario==='reviewer-empty'||scenario==='reviewer-unknown-cost'||scenario==='completed-partial'))expect(collection.results.runs.find(r=>r.case_id==='second')?.submissions[0]?.artifact).toEqual({answer:'ok'})
 } finally { await quality?.dispose();await ctx.fiber.dispose();await rm(root,{recursive:true,force:true}) }
})
