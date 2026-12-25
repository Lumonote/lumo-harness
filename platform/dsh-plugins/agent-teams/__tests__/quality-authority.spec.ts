import {expect,it,vi} from 'vitest'
import {qualityAuthority} from '../src/quality-authority.ts'
const config={governanceUrl:'http://governance',taskId:'task',projectId:'project',configurations:[],timeoutMs:1000}
const member={role:'worker',presetId:'preset',provider:'model-provider',model:'model',presetRevision:2,systemPrompt:'Work',skills:[]}
const body={realm:'realm',user_id:'owner',project_id:'project',task_id:'task',preset:{id:'preset',revision:2,provider:'model-provider',model_ref:'model',owner_user_id:'owner',project_id:'project',status:'active',max_budget_cents:0,timeout_seconds:10,connector_ids:[],knowledge_space_ids:[]}}
it('reads current governance role/project/preset authorization before every evaluation call',async()=>{
 const fetcher=vi.fn(async()=>Response.json(body)),check=qualityAuthority(config,'realm','owner','service-token',fetcher as typeof fetch)
 await check(member);await check(member)
 expect(fetcher).toHaveBeenCalledTimes(2)
 expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({owner_user_id:'owner',project_id:'project',agent_id:'preset',preset_revision:2,provider:'model-provider',model:'model'})
 for(const changed of [{...body,user_id:'other'},{...body,preset:{...body.preset,revision:3}},{...body,preset:{...body.preset,connector_ids:['secret']}}])await expect(qualityAuthority(config,'realm','owner','token',async()=>Response.json(changed))(member)).rejects.toThrow('authority')
 await expect(qualityAuthority(config,'realm','owner','token',async()=>new Response('',{status:403}))(member)).rejects.toThrow('403')
})
