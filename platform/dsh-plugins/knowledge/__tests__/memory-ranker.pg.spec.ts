import pg from 'pg'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PgKnowledgeProvider } from '../src/pg-provider.ts'
import { MEMORY_VECTOR_DDL } from '../src/memory-ranker.ts'
import { memoryContentDigest, type MemoryRankRequest } from '../../../shared/seam-contracts/knowledge-memory.ts'
import type { AddressInfo } from 'node:net'
import { createSeamHost } from '../../seam-host/src/server.ts'
import { SeamProxyClient } from '../../seam-proxy/src/client.ts'
import { searchProjectMemories } from '../../lumo-ui/src/memory-search.ts'

const dsn = process.env['LUMO_TEST_PG_DSN'] ?? process.env['KNOWLEDGE_TEST_DSN'], test = dsn ? it : it.skip
const closers: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of closers.splice(0)) await close() })
async function fixture() {
  const schema = `memory_rank_${randomUUID().replaceAll('-','')}`
  const admin = new pg.Pool({ connectionString: dsn })
  try { await admin.query(`CREATE SCHEMA ${schema}`) } finally { await admin.end() }
  const scoped = new URL(dsn!); scoped.searchParams.set('options', `-c search_path=${schema},public`)
  const connectionString = scoped.toString(), db = new pg.Pool({ connectionString })
  let during: (() => Promise<void>) | undefined
  // Controlled semantic model boundary: synonym terms share vectors while the
  // provider, durable cache, project authorization and source isolation are real.
  const embed = vi.fn(async (inputs: string[]) => { await during?.(); return inputs.map(text => /snapshots|backup|retention/i.test(text) ? [1,0,0] : /invoice/i.test(text) ? [0,1,0] : [0,0,1]) })
  const provider = new PgKnowledgeProvider({ connectionString, allowedRoles:['viewer'], embedding:{ dimension:3, embed }, embeddingModel:'fixture-v1' })
  // The memory projection deliberately has no pgvector dependency. Run its
  // production DDL unchanged; full ordinary vector startup has its own suite.
  await db.query(MEMORY_VECTOR_DDL)
  await db.query(MEMORY_VECTOR_DDL)
  await db.query(`CREATE TABLE projects(id TEXT PRIMARY KEY,realm TEXT,status TEXT);
    CREATE TABLE project_members(project_id TEXT,user_id TEXT);
    CREATE TABLE project_spaces(space_id TEXT PRIMARY KEY,project_id TEXT,realm TEXT);
    CREATE TABLE governance_users(realm TEXT,id TEXT,status TEXT);
    INSERT INTO projects VALUES('p','r','active'),('other','r','active');
    INSERT INTO project_members VALUES('p','alice'),('other','bob');
    INSERT INTO project_spaces VALUES('s','p','r'),('other-s','other','r');
    INSERT INTO governance_users VALUES('r','alice','active'),('r','bob','active');
    CREATE TABLE knowledge_sources(doc_id TEXT PRIMARY KEY,realm TEXT,space TEXT,title TEXT,source_version INTEGER,embedding_model TEXT,chunks JSONB,updated_at TIMESTAMPTZ DEFAULT now());`)
  closers.push(async () => { await provider.close(); await db.end(); const admin = new pg.Pool({ connectionString:dsn }); try { await admin.query(`DROP SCHEMA ${schema} CASCADE`) } finally { await admin.end() } })
  const request:MemoryRankRequest = { realm:'r',userId:'alice',roles:['viewer'],projectId:'p',text:'backup expiry',candidates:[
    { id:'a',revision:2,spaceId:'s',title:'Retention',text:'Snapshots last thirty days' },
    { id:'b',revision:2,spaceId:'s',title:'Billing',text:'Invoice payment is due on Monday' },
  ] }
  return { provider,db,embed,request,during:(fn:()=>Promise<void>)=>{during=fn} }
}
describe('isolated published-memory embedding cache (real PG)',()=>{
  test('ranks synonyms, persists only vectors, reuses the exact version and never leaks to ordinary knowledge',async()=>{
    const f=await fixture()
    const hits=await f.provider.rankMemoryCandidates(f.request)
    expect(hits).toEqual([{id:'a',revision:2,contentDigest:memoryContentDigest(f.request.candidates[0]!),score:1},{id:'b',revision:2,contentDigest:memoryContentDigest(f.request.candidates[1]!),score:0}])
    expect(f.embed.mock.calls[0]![0]).toHaveLength(3)
    await f.provider.rankMemoryCandidates(f.request)
    expect(f.embed.mock.calls[1]![0]).toEqual(['backup expiry'])
    const cache=(await f.db.query('SELECT * FROM knowledge_memory_vectors')).rows
    expect(cache).toHaveLength(2); expect(JSON.stringify(cache)).not.toContain('Snapshots')
    expect(await f.provider.listSources('r')).toEqual([])
    expect(await f.provider.getSource('a','r')).toBeUndefined()
    await f.db.query('DELETE FROM knowledge_memory_vectors')
    expect(await f.provider.rankMemoryCandidates(f.request)).toEqual(hits)
  })
  test('content/model/version changes and corrupted cached vectors cannot reuse old similarity',async()=>{
    const f=await fixture(); await f.provider.rankMemoryCandidates(f.request)
    const changed={...f.request,candidates:[{...f.request.candidates[0]!,text:'Invoice correction',title:'Billing',revision:3}]}
    expect((await f.provider.rankMemoryCandidates(changed))[0]!.score).toBe(0)
    await f.db.query(`UPDATE knowledge_memory_vectors SET vector='{NaN,0,0}' WHERE memory_id='a'`)
    expect((await f.provider.rankMemoryCandidates(changed))[0]!.score).toBe(0)
    await f.db.query(`UPDATE knowledge_memory_vectors SET embedding_model='retired-model'`)
    await f.provider.rankMemoryCandidates(changed)
    expect(f.embed.mock.calls.at(-1)![0]).toHaveLength(2)
    const old=await f.provider.rankMemoryCandidates(f.request)
    expect(old[0]!.score).toBe(1)
    expect(Number((await f.db.query(`SELECT revision FROM knowledge_memory_vectors WHERE memory_id='a' AND embedding_model='fixture-v1'`)).rows[0].revision)).toBe(3)
  })
  test('rejects cross-user/project access and rechecks membership after embedding awaits',async()=>{
    const f=await fixture()
    await expect(f.provider.rankMemoryCandidates({...f.request,userId:'bob'})).rejects.toMatchObject({code:'forbidden'})
    await expect(f.provider.rankMemoryCandidates({...f.request,realm:'foreign'})).rejects.toMatchObject({code:'forbidden'})
    expect(await f.provider.rankMemoryCandidates({...f.request,candidates:[{...f.request.candidates[0]!,spaceId:'other-s'}]})).toEqual([])
    f.during(async()=>{ await f.db.query(`DELETE FROM project_members WHERE user_id='alice'`) })
    await expect(f.provider.rankMemoryCandidates(f.request)).rejects.toMatchObject({code:'forbidden'})
  })
  test('never returns cached-only candidates and rejects malformed bounds before embedding',async()=>{
    const f=await fixture(); await f.provider.rankMemoryCandidates(f.request)
    expect(await f.provider.rankMemoryCandidates({...f.request,candidates:[]})).toEqual([])
    await expect(f.provider.rankMemoryCandidates({...f.request,candidates:Array.from({length:26},(_,i)=>({...f.request.candidates[0]!,id:`m${i}`}))})).rejects.toThrow('bounds')
    await expect(f.provider.rankMemoryCandidates({...f.request,candidates:[f.request.candidates[0]!,f.request.candidates[0]!]})).rejects.toThrow('candidate')
    expect(f.embed).toHaveBeenCalledTimes(1)
  })
  test('connects the BFF through signed HTTP to the real PG provider and drops a source revoked during recall',async()=>{
    const f=await fixture(), secret='memory-integration-secret-at-least-thirty-two-bytes'
    const server=createSeamHost({host:'127.0.0.1',port:0,maxBodyBytes:1<<20,tokens:new Map(),identityAssertionSecret:secret,resolveKnowledge:()=>f.provider,resolveGraph:()=>undefined,logger:{info(){},warn(){},error(){}}})
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
    closers.unshift(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()))})
    const client=new SeamProxyClient({endpoints:[`http://127.0.0.1:${(server.address() as AddressInfo).port}`],realm:'r',userId:'deployment',roles:['admin'],identityAssertionSecret:secret,maxAttempts:1})
    const principal={realm:'r',userId:'alice',roles:['viewer']}, candidate=f.request.candidates[0]!
    const source={...candidate,realm:'r',project_id:'p',space_id:'s',task_id:'t',run_id:'run',state:'published',source_sha256:'a'.repeat(64)}
    let revoked=false
    const governance=async(_path:string,method?:string)=>({ok:true,status:200,data:method==='POST'?{memories:revoked?[]:[source]}:{memories:[source],next_cursor:''}})
    const options={principal,projectId:'p',query:'backup expiry',limit:20,governance,rankMemories:client.rankMemoriesAs.bind(client),signal:new AbortController().signal}
    expect((await searchProjectMemories(options)).memories[0]!.retrieval.matched_by).toEqual(['semantic'])
    f.during(async()=>{revoked=true})
    expect((await searchProjectMemories(options)).memories).toEqual([])
    expect(await f.provider.listSources('r')).toEqual([])
  })
})
