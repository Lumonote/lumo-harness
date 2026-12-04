import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { PgKnowledgeProvider } from '../src/pg-provider.ts'
import { schemaDsn } from './pg-schema.ts'
import type { LibraryContentWrite } from '../../../shared/seam-contracts/library-content.ts'
import { libraryContentReference } from '../../../shared/seam-contracts/library-content.ts'
import { MANAGED_CONTENT_DDL } from '../../../shared/managed-content.ts'
import { managedContentKey } from '../../../shared/seam-contracts/managed-content.ts'

const DSN = process.env['KNOWLEDGE_TEST_DSN'] ?? process.env['LUMO_TEST_PG_DSN']
const test = DSN ? it : it.skip
async function fixture() {
  const connectionString=await schemaDsn(DSN!, 'knowledge_content_test')
  const embed=vi.fn(async(texts:readonly string[])=>texts.map(()=>[.1,.2,.3]))
  const provider=new PgKnowledgeProvider({connectionString,embedding:{dimension:3,embed},embeddingModel:'m1',allowedRoles:['viewer']})
  await provider.init()
  const realm=`content-${randomUUID()}`, docId=`file-${randomUUID()}`, db=new pg.Pool({connectionString})
  await db.query(MANAGED_CONTENT_DDL)
  const reserve=async(reference:string,size:number,sha:string)=>{
    const objectId=randomUUID(),key=managedContentKey(realm,objectId,sha)
    await db.query("INSERT INTO managed_content_objects(realm,object_id,storage_id,object_key,sha256,byte_size,reservation_kind,reservation_id,state,retain_until,grace_ms) VALUES($1,$2,'test',$3,$4,$5,'knowledge-file',$6,'ready',now(),0)",[realm,objectId,key,sha,size,reference])
    return key
  }
  const file={realm,docId,folderId:null,filename:'报告.md',mimeType:'text/markdown',objectKey:`${realm}/content/original`,byteSize:8,sha256:'a'.repeat(64),ownerUserId:'owner',extractionState:'ready' as const,ocrState:'not_needed' as const,createdAt:new Date().toISOString()}
  file.objectKey=await reserve(docId,8,file.sha256)
  await provider.createLibraryFile(file)
  await provider.upsertSource({realm,docId,space:'library',title:file.filename,chunks:[{text:'旧正文',metadata:{libraryFile:true,entities:['项目甲']}}]})
  const input:LibraryContentWrite={realm,docId,actorUserId:'owner',roles:['viewer'],isAdmin:false,requestId:randomUUID(),expectedRevision:1,expectedSha256:file.sha256,filename:file.filename,mimeType:file.mimeType,objectKey:`${realm}/content/new`,byteSize:12,sha256:'b'.repeat(64),chunks:[{text:'新正文',metadata:{libraryFile:true}}],extractionState:'ready'}
  input.objectKey=await reserve(libraryContentReference(docId,input.requestId),12,input.sha256)
  const close=async()=>{await provider.close();for(const table of ['knowledge_library_file_grants','knowledge_library_files','knowledge_chunks','knowledge_sources','knowledge_tombstones','knowledge_graph_outbox','knowledge_vector_outbox','platform_storage_charges','platform_storage_limits','managed_content_references','managed_content_objects'])await db.query(`DELETE FROM ${table} WHERE realm=$1`,[realm]);await db.end()}
  return {provider,realm,docId,file,input,db,embed,close,connectionString}
}
describe('资料正文原子保存（真实 PG）',()=>{
  test('保存、幂等重试、版本历史与来源投影保持一致',async()=>{
    const f=await fixture()
    try {
      const saved=await f.provider.saveLibraryContent(f.input)
      expect(saved).toMatchObject({revision:2,sha256:f.input.sha256,canEdit:true})
      expect(await f.provider.saveLibraryContent(f.input)).toMatchObject({revision:2})
      expect(await f.provider.getSource(f.docId,f.realm)).toMatchObject({doc:{sourceVersion:2},chunks:[{text:'新正文',metadata:{entities:['项目甲']}}]})
      const versions=await f.provider.listLibraryVersions(f.input)
      expect(versions.map(v=>[v.revision,v.sha256])).toEqual([[2,f.input.sha256],[1,f.file.sha256]])
      expect((await f.db.query('SELECT bytes FROM platform_storage_charges WHERE realm=$1 AND released_at IS NULL',[f.realm])).rows.map(r=>Number(r.bytes)).sort((a,b)=>a-b)).toEqual([8,12])
      expect((await f.db.query('SELECT 1 FROM managed_content_references WHERE realm=$1 AND released_at IS NULL',[f.realm])).rowCount).toBe(2)
    }finally{await f.close()}
  })
  test('并发保存只有一次生效，旧版本和只读用户不能写入',async()=>{
    const f=await fixture()
    try {
      const results=await Promise.allSettled([f.provider.saveLibraryContent(f.input),f.provider.saveLibraryContent({...f.input,requestId:randomUUID(),sha256:'c'.repeat(64),objectKey:`${f.realm}/content/other`})])
      expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1)
      await expect(f.provider.saveLibraryContent({...f.input,actorUserId:'stranger',requestId:randomUUID()})).rejects.toMatchObject({code:'forbidden'})
      await expect(f.provider.listLibraryVersions({...f.input,actorUserId:'stranger'})).rejects.toMatchObject({code:'forbidden'})
      expect(await f.provider.listLibraryVersions(f.input)).toHaveLength(2)
    }finally{await f.close()}
  })
  test('删除文件会释放所有历史计费引用且历史不可再读',async()=>{
    const f=await fixture()
    try {
      await f.provider.saveLibraryContent(f.input)
      await f.provider.deleteLibraryFile({...f.input,expectedRevision:2,expectedSha256:f.input.sha256})
      expect((await f.db.query('SELECT 1 FROM platform_storage_charges WHERE realm=$1 AND released_at IS NULL',[f.realm])).rowCount).toBe(0)
      expect((await f.db.query('SELECT 1 FROM managed_content_references WHERE realm=$1 AND released_at IS NULL',[f.realm])).rowCount).toBe(0)
      await expect(f.provider.listLibraryVersions(f.input)).rejects.toBeDefined()
    }finally{await f.close()}
  })
  test('嵌入期间被撤权不能发布，正文、来源和历史都保持原版',async()=>{
    const f=await fixture()
    try {
      const grant={realm:f.realm,actorUserId:'owner',roles:['viewer'],isAdmin:false,resourceType:'file' as const,resourceId:f.docId}
      await f.provider.setLibraryGrants({...grant,grants:[{type:'user',id:'editor',access:'editor'}]})
      f.embed.mockImplementationOnce(async texts=>{await f.provider.setLibraryGrants({...grant,grants:[]});return texts.map(()=>[.1,.2,.3])})
      await expect(f.provider.saveLibraryContent({...f.input,actorUserId:'editor'})).rejects.toMatchObject({code:'forbidden'})
      expect(await f.provider.getLibraryFile(f.docId,f.realm)).toMatchObject({revision:1,sha256:f.file.sha256})
      expect(await f.provider.getSource(f.docId,f.realm)).toMatchObject({doc:{sourceVersion:1}})
      expect(await f.provider.listLibraryVersions(f.input)).toHaveLength(1)
    }finally{await f.close()}
  })
  test('重命名与正文保存竞争时拒绝旧CAS，重载后保存保留两个正文引用',async()=>{
    const f=await fixture()
    try {
      await f.provider.updateLibraryFile({...f.input,filename:'重命名.md'})
      await expect(f.provider.saveLibraryContent(f.input)).rejects.toMatchObject({name:'KnowledgeSourceConflictError'})
      await f.provider.saveLibraryContent({...f.input,filename:'重命名.md',expectedRevision:2})
      expect(await f.provider.listLibraryVersions(f.input)).toMatchObject([{revision:3,filename:'重命名.md'},{revision:2,sha256:f.file.sha256}])
      expect((await f.db.query('SELECT COUNT(*)::int AS count FROM platform_storage_charges WHERE realm=$1 AND released_at IS NULL',[f.realm])).rows[0].count).toBe(2)
    }finally{await f.close()}
  })
  test('配额失败原子回滚且同一保存标识随后可重试',async()=>{
    const f=await fixture()
    try {
      await f.db.query("UPDATE platform_storage_limits SET limit_bytes=8 WHERE realm=$1 AND scope='realm'",[f.realm])
      await expect(f.provider.saveLibraryContent(f.input)).rejects.toMatchObject({code:'storage_quota_exceeded'})
      expect(await f.provider.getLibraryFile(f.docId,f.realm)).toMatchObject({revision:1})
      expect(await f.provider.getSource(f.docId,f.realm)).toMatchObject({doc:{sourceVersion:1}})
      expect((await f.db.query('SELECT 1 FROM knowledge_library_versions WHERE realm=$1',[f.realm])).rowCount).toBe(0)
      await f.db.query("UPDATE platform_storage_limits SET limit_bytes=NULL WHERE realm=$1 AND scope='realm'",[f.realm])
      expect(await f.provider.saveLibraryContent(f.input)).toMatchObject({revision:2})
    }finally{await f.close()}
  })
  test('空正文移除旧检索片段，重新初始化不重复计费或丢失历史',async()=>{
    const f=await fixture();let restarted:PgKnowledgeProvider|undefined
    try {
      await f.provider.saveLibraryContent({...f.input,chunks:[],byteSize:0,objectKey:`${f.realm}/content/empty`})
      expect(await f.provider.getSource(f.docId,f.realm)).toMatchObject({doc:{sourceVersion:2},chunks:[]})
      expect((await f.db.query('SELECT 1 FROM knowledge_chunks WHERE realm=$1',[f.realm])).rowCount).toBe(0)
      restarted=new PgKnowledgeProvider({connectionString:f.connectionString,embedding:{dimension:3,embed:async texts=>texts.map(()=>[.1,.2,.3])},embeddingModel:'m1',allowedRoles:['viewer']})
      await restarted.init()
      expect(await restarted.listLibraryVersions(f.input)).toHaveLength(2)
      expect((await f.db.query('SELECT COUNT(*)::int AS count FROM platform_storage_charges WHERE realm=$1 AND released_at IS NULL',[f.realm])).rows[0].count).toBe(2)
    }finally{await restarted?.close();await f.close()}
  })
})
