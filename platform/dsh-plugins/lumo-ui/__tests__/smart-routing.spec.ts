import { describe, expect, it } from 'vitest'
import { classify, history, quotaFor, rateKey, recommend, validRate, type RoutingInput } from '../src/client/smart-routing.ts'
import type { RoomStep, RoomView } from '../../acp-engines/src/role-room-model.ts'

const now = Date.parse('2026-12-12T01:00:00.000Z')
const stamp = (delta = 0) => new Date(now + delta).toISOString()
const quota = (usedPercent: number, engineId = 'codex') => ({
  engineId, updatedAt: stamp(), windows: [{ label: '5h', usedPercent, resetsAt: stamp(60000), scope: 'account' as const }],
})
const base: RoutingInput = {
  targets: [{ id: 'a', engineId: 'codex', name: 'A', current: 'fast' },
    { id: 'b', engineId: 'second', name: 'B', current: 'other' }],
  engines: ['codex','second'].map(id => ({ id, label: id, available: true, protocol: 'acp', adapterCapabilities: { codeEdit: true } })),
  text: '解释一下这个问题', mode: 'balanced', usage: [], now, rates: {}, tokens: { input: 2000, output: 1000 },
}
const rank = (fields: Partial<RoutingInput> = {}) => recommend({ ...base, ...fields })
const step = (patch: Partial<RoomStep> = {}): RoomStep => ({
  roleId: 'a', engineId: 'codex', modelId: 'fast', state: 'completed', purpose: 'reply', text: '', startedAt: stamp(), endedAt: stamp(1000), ...patch,
})
const room = (...steps: RoomStep[]) => ({ turns: [{ steps }] } as RoomView)

describe('可解释调度', () => {
  it.each([
    ['审查代码并提出修改建议', 'review'], ['设计多租户架构', 'planning'], ['写单元测试', 'testing'],
    ['调整前端样式', 'frontend'], ['数据库接口', 'backend'], ['翻译 README', 'documentation'],
    ['用 CUDA 跑模型', 'gpu'], ['refactor the code', 'general'], ['你好吗', 'question'],
  ])('%s', (text, task) => expect(classify(text).task).toBe(task))

  it('checks actual adapter declarations independently of skill and role names', () => {
    const engines = [{...base.engines[0]!, adapterCapabilities: {}}, {...base.engines[1]!, available: false}]
    const targets = [{ ...base.targets[0]!, role: { id:'a', name:'editor', instruction:'修改代码', engineId:'codex', capabilities:['general'], skills:['codeEdit'] } }, base.targets[1]!]
    expect(rank({ text:'大规模重构仓库', targets, engines }).every(item => item.blocked)).toBe(true)
    expect(rank({ text:'跨模块大规模代码修改', targets, engines }).every(item => item.blocked)).toBe(true)
    expect(classify('修改整个仓库中的文件').needs).toEqual(['codeEdit'])
    expect(rank({ text:'只读分析重构方案', targets, engines })[0]!.blocked).toBe('')
    expect(rank({ image: true }).every(item => item.blocked)).toBe(true)
    expect(classify('操作电脑和联网搜索').needs).toEqual(['webSearch','computerUse'])
  })

  it('uses explicit responsibilities for routine coding and reported model variants for reasoning', () => {
    const targets = [{...base.targets[0]!, alternatives: true, models: { source: 'config' as const, availableModels: [{id:'think-pro', name:'Pro'}] }},
      {...base.targets[1]!, role: {id:'b',name:'B',engineId:'second',instruction:'接口',capabilities:['backend']}}]
    expect(rank({ targets, text:'请写后端接口' })[0]!.target.id).toBe('b')
    expect(rank({ targets, text:'复杂系统架构' })[0]!.choice.id).toBe('think-pro')
    expect(rank({ targets, text:'用简单语言解释' })[0]!.choice.id).toBe('')
  })

  it('excludes the author and same resolved model, offers a distinct real option', () => {
    const engines = [base.engines[0]!, {...base.engines[1]!,configModel:{modelId:'fast',field:'model',path:'cfg',aliases:{alias:'fast'}}}]
    const targets = [base.targets[0]!, {...base.targets[1]!, current:'alias', alternatives:true,
      models:{source:'config' as const,availableModels:[{id:'alias',name:'alias'}, {id:'reviewer',name:'Other'}]}}]
    const result = rank({ text:'代码评审', engines, targets, author:'a' })
    expect(result.filter(row => !row.blocked).map(r => r.choice.id)).toEqual(['reviewer'])
    expect(result.find(row => row.target.id === 'a')!.blocked).toContain('作者')
    expect(rank({ text:'评审', engines, targets, author:'a', usage:[quota(100,'second')] }).every(r => r.blocked)).toBe(true)
  })

  it('keeps the current session on ties and avoids the last author model even after a switch', () => {
    const targets = [{ ...base.targets[1]!, continuation:true }, { ...base.targets[0]!, current:'switched' }]
    expect(rank({targets})[0]!.target.id).toBe('a')
    const prior = room(step({modelId:'other'}),step({modelId:'switched',state:'failed'}))
    expect(rank({targets, room:prior, text:'请评审', author:'a'}).every(r => r.blocked)).toBe(true)
    const shared = targets.map(t => ({...t, role:{...t, instruction:'',agentId:'same'}}))
    expect(rank({targets:shared, text:'请评审', author:'a'}).every(r => r.blocked.includes('作者'))).toBe(true)
  })

  it('uses only fresh whole-account windows and routes around exhausted or low headroom accounts', () => {
    const full = quota(100)
    expect(quotaFor({ ...full, windows:[...quota(5).windows,...full.windows] },now)?.remaining).toBe(0)
    expect(rank({usage:[full]})[0]!.target.id).toBe('b')
    expect(rank({usage:[quota(99.999)]}).every(r => !r.blocked)).toBe(true)
    expect(rank({usage:[quota(96)]})[0]!.target.id).toBe('b')
    expect(quotaFor({ ...full, updatedAt:stamp(-300001) }, now)).toBeUndefined()
    expect(quotaFor({ ...full, updatedAt:stamp(120000) }, now)).toBeUndefined()
    expect(quotaFor(full, now+60001)).toBeUndefined()
    expect(quotaFor(quota(NaN), now)).toBeUndefined()
    const byGroup = { ...full, windows:[{...full.windows[0]!,scope:'group' as const}] }
    expect(rank({usage:[byGroup]}).every(r => !r.blocked)).toBe(true)
    expect(quotaFor({...byGroup,engineId:'antigravity',windows:[{usedPercent:100,label:'group'}]},now)?.account).toBe(false)
  })

  it('compares input and output cost under the chosen workload without treating absent rates as free', () => {
    const rates = { [rateKey('codex','fast')]: {input:10, output:1}, [rateKey('second','other')]: {input:1,output:10} }
    expect(rank({rates,mode:'cost'})[0]!.target.id).toBe('b')
    expect(rank({rates,mode:'cost',tokens:{input:1,output:10000}})[0]!.target.id).toBe('a')
    expect(rank({rates:{[rateKey('second','other')]:{input:0,output:0}},mode:'cost'})[0]!.estimate).toBe(0)
    expect(rank()[0]!.estimate).toBeUndefined()
    for (const input of [NaN,Infinity,-1,'3',null]) expect(validRate({input,output:5})).toBe(false)
  })

  it('isolates role, model and engine; ignores context, cancelled actions and incomplete timing', () => {
    const metrics = history([step({state:'failed', costUsd:0}), step({endedAt:stamp(-100), contextUsage:{used:500,size:512}}),
      step({state:'cancelled',costUsd:100})])
    expect(metrics).toMatchObject({attempts:2,successes:1,priced:1,cost:0})
    expect(metrics.meanMs).toBeUndefined()
    const prior = room(step({engineId:'old'}),step({modelId:'old'}),step({purpose:'summary'}),step({state:'failed'}))
    expect(rank({room:prior}).find(r=>r.target.id==='a')!.stats.attempts).toBe(1)
  })

  it('ranks by empirical history in all four modes', () => {
    const slow = step({ roleId:'b', modelId:'other', engineId:'second', endedAt:stamp(120000), costUsd:0.003 })
    const data = room(slow, slow, slow, step({costUsd:0.1}), step({state:'failed'}), step({state:'failed'}))
    expect(rank({ room:data, mode:'cost' })[0]!.target.id).toBe('b')
    expect(rank({ room:data, mode:'quality' })[0]!.target.id).toBe('b')
    expect(rank({ room:data, mode:'balanced' })[0]!.target.id).toBe('b')
    expect(rank({ room:data, mode:'speed' })[0]!.target.id).toBe('a')
  })
})
