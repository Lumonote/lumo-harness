import { describe,expect,it,vi } from 'vitest'
import type { AddressInfo } from 'node:net'
import { createSeamHost } from '../src/server.ts'
import { SeamProxyClient } from '../../seam-proxy/src/client.ts'
import { issueIdentityAssertion,SEAM_IDENTITY_AUDIENCE } from '../../../shared/seam-contracts/identity.ts'
import type { MemoryRankRequest } from '../../../shared/seam-contracts/knowledge-memory.ts'

const secret='memory-rank-fixture-secret-with-at-least-thirty-two-bytes'
const input:MemoryRankRequest={realm:'r',userId:'alice',roles:['viewer'],projectId:'p',text:'backup',candidates:[{id:'a',revision:2,spaceId:'s',title:'Retention',text:'Snapshots last thirty days'}]}
describe('memory candidate ranking remote authority',()=>{
  it('binds the provider call to the signed current user, refusing forged identities and unsigned legacy mode',async()=>{
    const rankMemoryCandidates=vi.fn(async(request:MemoryRankRequest)=>[{id:request.candidates[0]!.id,revision:2,score:1,contentDigest:'a'.repeat(64)}])
    const provider={rankMemoryCandidates,async query(){return[]},async ingest(){},async remove(){},async rebuild(){}}
    for(const signed of [true,false]) {
      const server=createSeamHost({host:'127.0.0.1',port:0,maxBodyBytes:1<<20,tokens:new Map(),...(signed?{identityAssertionSecret:secret}:{}),resolveKnowledge:()=>provider,resolveGraph:()=>undefined,logger:{info(){},warn(){},error(){}}})
      await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
      const endpoint=`http://127.0.0.1:${(server.address() as AddressInfo).port}`
      try {
        if(signed) {
          const client=new SeamProxyClient({endpoints:[endpoint],realm:'r',userId:'deployment',roles:['admin'],identityAssertionSecret:secret,maxAttempts:1})
          expect(await client.rankMemoriesAs({realm:'r',userId:'alice',roles:['viewer']},input,new AbortController().signal)).toHaveLength(1)
          expect(rankMemoryCandidates.mock.calls[0]![0]).toMatchObject({realm:'r',userId:'alice',roles:['viewer']})
        }
        const before=rankMemoryCandidates.mock.calls.length
        for(const candidate of [{...input,userId:'other'}, {...input,roles:['admin']}, {...input,realm:'foreign'}]) {
          const headers=signed?issueIdentityAssertion({realm:'r',userId:'alice',roles:['viewer']},{audience:SEAM_IDENTITY_AUDIENCE,secret}):{'x-lumo-realm':'r'}
          const response=await fetch(`${endpoint}/seam/knowledge/rankMemoryCandidates`,{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({seam:'knowledge',method:'rankMemoryCandidates',args:[candidate]})})
          expect(response.status).toBe(403)
        }
        expect(rankMemoryCandidates).toHaveBeenCalledTimes(before)
      } finally { await new Promise<void>(resolve=>server.close(()=>resolve())) }
    }
  })
})
