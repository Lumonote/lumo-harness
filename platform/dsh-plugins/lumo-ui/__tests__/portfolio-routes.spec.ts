import type { IncomingMessage, ServerResponse } from 'node:http'
import { expect, it, vi } from 'vitest'
import { handleCapabilityProgressRoutes } from '../src/capability-progress-routes.ts'

it('forwards a full summary page with its cursor and conditional version, rejecting ambiguous or invalid filters locally',async()=>{
  const path = '/lumo/api/projects/portfolio/summary'
  const upstream = vi.fn().mockResolvedValue({status:200,ok:true,data:{}})
  const writeJson = vi.fn()
  const deps = {identity:{realm:'r',userId:'u'},config:{},requireClusterReady:()=>true,
    upstream,writeJson,writeUpstream:vi.fn()} as unknown as Parameters<typeof handleCapabilityProgressRoutes>[3]
  const run = (query:string)=>handleCapabilityProgressRoutes({url:path+'?'+query,method:'GET'} as IncomingMessage,{} as ServerResponse,path,deps)
  const projects = Array.from({length:12},(_,i)=>'project=p'+i).join('&')
  const query = projects+'&cursor=next_2-A&known='+'a'.repeat(64)
  expect(await run(query)).toBe(true)
  expect(upstream.mock.calls[0]?.slice(1,4)).toEqual([deps.identity,'governance','/v1/workforce/portfolio?'+query])
  expect(writeJson).not.toHaveBeenCalled()
  for (const invalid of ['','project=p&project=p',projects+'&project=extra','project=..','project=p&realm=other',
    'project=p&cursor=%2F','project=p&known=z',query+'&known='+'a'.repeat(64),query+'&cursor=next']) {
    expect(await run(invalid)).toBe(true)
    expect(writeJson.mock.lastCall?.[1]).toBe(400)
    writeJson.mockClear()
  }
  expect(upstream).toHaveBeenCalledTimes(1)
})
