import {randomUUID} from 'node:crypto'
import {Readable} from 'node:stream'
import pg from 'pg'
import {expect,it} from 'vitest'
import {PgManagedContentStore} from '../../object-store/src/managed-content.ts'
import {PgKnowledgeProvider} from '../src/pg-provider.ts'
import {schemaDsn} from './pg-schema.ts'
import {handleLibraryContentRoutes,libraryEditorIdentity} from '/Users/palmer/IdeaProjects/projectSync/AI/project/lumo-harness/platform/dsh-plugins/lumo-ui/src/library-content-routes.ts'
const DSN=process.env['KNOWLEDGE_TEST_DSN'] ?? process.env['LUMO_TEST_PG_DSN']
const test=DSN?it:it.skip
test('known CAS conflict should release the uncommitted managed reservation for collection',async()=>{
 const connectionString=await schemaDsn(DSN!,'knowledge_content_rejection_test'),realm=`review-${randomUUID()}`,docId=`file-${randomUUID()}`,savedId=randomUUID(),bytes=Buffer.from('original')
 const stored=new Map<string,Buffer>(),db=new pg.Pool({connectionString})
 const objects=new PgManagedContentStore({connectionString,storageId:'doc-spec-memory',retentionMs:0,graceMs:0},{put:async(r,k,b)=>{stored.set(`${r}/${k}`,b)},delete:async(r,k)=>{stored.delete(`${r}/${k}`)}})
 const knowledge=new PgKnowledgeProvider({connectionString,allowedRoles:['viewer'],embeddingModel:'test',embedding:{dimension:3,embed:async texts=>texts.map(()=>[.1,.2,.3])}})
 try{
  await objects.init();await knowledge.init();const original=await objects.put({realm,kind:'knowledge-file',referenceId:docId},bytes)
  await knowledge.createLibraryFile({realm,docId,folderId:null,filename:'review.md',mimeType:'text/markdown',objectKey:original.objectKey,byteSize:bytes.length,sha256:original.sha256,ownerUserId:'u',extractionState:'ready',ocrState:'not_needed',createdAt:new Date().toISOString()})
  let status=0,body:any
  const req=Object.assign(Readable.from([]),{method:'PUT',url:`/lumo/api/knowledge/library/files/${docId}/editor`,headers:{'x-lumo-editor-identity':libraryEditorIdentity({realm,userId:'u',roles:['viewer']}),'x-lumo-expected-revision':'99','x-lumo-expected-sha256':original.sha256,'x-lumo-save-id':savedId}})
  const res={setHeader(){},writeHead(){},end(){}}
  await handleLibraryContentRoutes(req as never,res as never,{identity:{realm,userId:'u',roles:['viewer']},knowledge,objects:{managedContent:objects,putContent:async()=>{throw new Error('unexpected')},get:async(_r,k)=>({body:stored.get(k)!})},isAdmin:false,readBody:async()=>Buffer.from('rejected changed'),writeJson:(_r,s,v)=>{status=s;body=v}})
  expect(status).toBe(409)
  const rows=(await db.query('SELECT reservation_active, (SELECT count(*)::int FROM managed_content_references r WHERE r.realm=o.realm AND r.object_id=o.object_id AND released_at IS NULL) AS live FROM managed_content_objects o WHERE realm=$1 AND reservation_id=$2',[realm,`version-${docId}-${savedId}`])).rows
  expect(rows).toEqual([{reservation_active:false,live:0}])
  expect(await objects.candidates(realm)).toHaveLength(1)
 }finally{await knowledge.close();await objects.close();await db.query('DELETE FROM knowledge_library_files WHERE realm=$1',[realm]);await db.query('DELETE FROM platform_storage_charges WHERE realm=$1',[realm]);await db.query('DELETE FROM platform_storage_limits WHERE realm=$1',[realm]);await db.query('DELETE FROM managed_content_references WHERE realm=$1',[realm]);await db.query('DELETE FROM managed_content_objects WHERE realm=$1',[realm]);await db.end()}
})
