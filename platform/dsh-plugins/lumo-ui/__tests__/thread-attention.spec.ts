import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { api, type Config } from '../src/index.ts'
import { encodeIdentityAssertion, signIdentityAssertion } from '../src/identity.ts'

const secret = 'test-identity-assertion-secret-32-bytes-long'
const config = {realm:'fallback',userId:'fallback',roles:[],identityAssertionSecret:secret,
  deploymentMode:'cluster',clusterStatus:'ready',governanceUrl:'http://governance.invalid',
  controlPlaneToken:'testing',timeoutMs:5000} as Config
const created_at = '2026-12-22T02:00:00Z'
const row = { id:'thread-'+'2'.repeat(64), thread_id:'th',project_id:'p',task_id:'task',node_id:'n',attempt:2,
  state:'claimed',reason:'projection_pending',last_progress_at:created_at,created_at,reconcile_available:true,
  prompt:'private text',claim_token:'never send',coordinator_session_ref:'secret-ref' }
const scope = {realm:'r',userId:'u',projectId:'p'}
const body = {id:row.id,taskId:'task',action:'reconcile',expectedRealm:'r',expectedUser:'u'}

function fixture(role='editor',access='contributor') {
  const registry = {
    listThreads: async ()=>[],
    threadCommandAttention: vi.fn(async (_input:unknown)=>({items:[row,{...row,id:'hidden',task_id:'other'}],next_cursor:'next'})),
    reconcileThreadCommand: vi.fn(async (_input:unknown)=>({id:row.id,state:'completed',prompt:'private text'})),
    reauthorizeScheduled: vi.fn(async (_input:unknown)=>{}),
  }
  vi.stubGlobal('fetch',vi.fn(async (input:string,init: RequestInit)=>{
    const url = new URL(input)
    const headers = new Headers(init.headers)
    expect(headers.get('X-Lumo-User')).toBe('u')
    if (url.pathname==='/v1/projects/p/plans') return Response.json({project:'p',realm:'r',user:'u',role})
    if (url.pathname==='/v1/delegations/task') return Response.json({realm:'r',project_id:'p',id:'task',access})
    return Response.json({}, {status:404})
  }))
  const run = async (request?:unknown,query='')=>{
    const encoded = encodeIdentityAssertion({aud:'lumo-ui',exp:Math.floor(Date.now()/1000)+60,realm:'r',userId:'u',roles:['operator']})
    const req = Object.assign(Readable.from(request?[Buffer.from(JSON.stringify(request))]:[]),{
      url:'/lumo/api/projects/p/thread-commands'+query,method:request?'POST':'GET',
      headers:{'x-lumo-identity':encoded,'x-lumo-identity-signature':signIdentityAssertion(encoded,secret),
        'content-type':'application/json','x-lumo-api-request':'1'},
    })
    const result={status:0,data:{} as any}
    const res={setHeader:()=>{},writeHead:(status:number)=>{result.status=status},end:(s:string)=>{result.data=JSON.parse(s)}}
    await api(config,undefined,undefined,undefined,undefined,req as never,res as never,undefined,undefined,undefined,undefined,registry)
    return result
  }
  return {registry,run}
}
afterEach(()=>vi.unstubAllGlobals())
it('checks signed actor, project and each visible task, returning only a narrow projection',async()=>{
  const {run,registry}=fixture()
  const response=await run(undefined,'?after=abc')
  expect(response.status).toBe(200)
  expect(registry.threadCommandAttention).toHaveBeenCalledWith({...scope,after:'abc'})
  expect(response.data.items).toHaveLength(1)
  expect(response.data.items[0]).toMatchObject({id:row.id,editable:true})
  expect(JSON.stringify(response.data)).not.toMatch(/private text|secret-ref|never send|hidden/)
  expect(response.data.next_cursor).toBe('next')
})
it('reconciles only the scoped command and does not forward the receipt to a browser',async()=>{
  const {run,registry}=fixture()
  expect(await run(body)).toEqual({status:200,data:{...scope,id:row.id,action:'reconcile'}})
  expect(registry.reconcileThreadCommand).toHaveBeenCalledWith({...scope,id:row.id,taskId:'task'})
})
it.each([['another','completed'],[row.id,'claimed'],[row.id,'unexpected']])('does not report an unconfirmed receipt (%s / %s)',async(id,state)=>{
  const {run,registry}=fixture()
  registry.reconcileThreadCommand.mockResolvedValueOnce({id,state,prompt:'private text'})
  const result = await run(body)
  expect(result.status).toBe(409)
  expect(JSON.stringify(result)).not.toContain('private text')
})
it.each([['viewer','contributor'],['owner','viewer']])('requires both task and project write permissions (%s / %s)',async(role,access)=>{
  const {run,registry}=fixture(role,access)
  expect((await run()).data.items[0].editable).toBe(false)
  expect((await run(body)).status).toBe(403)
  expect(registry.reconcileThreadCommand).not.toHaveBeenCalled()
})
it('rejects forged identity, raw grants, unrecognised commands, missing tasks and obsolete account views',async()=>{
  const {run,registry}=fixture()
  for (const extra of [{realm:'x'},{claim_token:'token'},{action:'force'},{taskId:'..'}]) {
    expect((await run({...body,...extra})).status).toBe(400)
  }
  expect((await run(undefined,'?realm=x')).status).toBe(400)
  expect((await run({...body,taskId:'other'})).status).toBe(403)
  expect((await run({...body,expectedUser:'old'})).status).toBe(403)
  expect(registry.reconcileThreadCommand).not.toHaveBeenCalled()
})
it('requires exact prior expiry and redacts errors',async()=>{
  const {run,registry}=fixture()
  expect((await run({...body,action:'reauthorize'})).status).toBe(400)
  const target={...body,action:'reauthorize',expectedExpiry:created_at}
  registry.reauthorizeScheduled.mockRejectedValueOnce(Error('Thread command authorization changed'))
  expect((await run(target)).status).toBe(409)
  expect((await run(target)).status).toBe(200)
  expect(registry.reauthorizeScheduled).toHaveBeenLastCalledWith({...scope,id:row.id,taskId:'task',expectedExpiry:created_at,signal:expect.any(AbortSignal)})
  registry.threadCommandAttention.mockRejectedValueOnce(Error('secret-ref'))
  const fail=await run()
  expect(fail.status).toBe(503)
  expect(JSON.stringify(fail)).not.toContain('secret-ref')
})
