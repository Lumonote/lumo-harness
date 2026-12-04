import type pg from 'pg'
import { forbidden } from '../../../shared/seam-contracts/errors.ts'
import type { KnowledgeIngest, KnowledgeLibraryFile } from '../../../shared/seam-contracts/knowledge.ts'
import { libraryContentReference, type LibraryContentActor, type LibraryContentWrite, type LibraryContentVersion } from '../../../shared/seam-contracts/library-content.ts'
import { registerKnowledgeStorage, releaseKnowledgeStorage } from '../../../shared/storage-ledger.ts'
import { pinManagedContent, releaseManagedContent } from '../../../shared/managed-content.ts'

export const LIBRARY_CONTENT_DDL = `
CREATE TABLE IF NOT EXISTS knowledge_library_versions (
 realm TEXT NOT NULL, doc_id TEXT NOT NULL REFERENCES knowledge_library_files(doc_id) ON DELETE CASCADE,
 revision BIGINT NOT NULL CHECK(revision>0), filename TEXT NOT NULL, mime_type TEXT NOT NULL,
 object_key TEXT NOT NULL, sha256 TEXT NOT NULL, byte_size BIGINT NOT NULL CHECK(byte_size>=0),
 reference_id TEXT NOT NULL, author_user_id TEXT NOT NULL, request_id TEXT,
 expected_revision BIGINT, expected_sha256 TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(realm,doc_id,revision), UNIQUE(realm,doc_id,request_id)
);`
interface Deps {
  pool: pg.Pool
  embed(texts: readonly string[]): Promise<number[][]>
  embeddingModel: string
  lockAcl(client: pg.PoolClient, realm: string): Promise<void>
  lockSource(client: pg.PoolClient, docId: string): Promise<{realm:string;source_version:number}|undefined>
  access(input: {realm:string;docId:string;userId:string;roles:string[];isAdmin:boolean;access:'viewer'|'editor'}, client:pg.PoolClient):Promise<boolean>
  writeSource(client: pg.PoolClient, entry: KnowledgeIngest, vectors:number[][]):Promise<unknown>
}
interface Row {
  doc_id:string; realm:string; folder_id:string|null; filename:string; mime_type:string; object_key:string
  byte_size:string|number; sha256:string; owner_user_id:string; extraction_state:KnowledgeLibraryFile['extractionState']
  ocr_state:KnowledgeLibraryFile['ocrState']; created_at:string; revision:string|number
}
type VersionRow = {doc_id:string;revision:string|number;filename:string;mime_type:string;sha256:string;byte_size:string|number;author_user_id:string;created_at:string;object_key:string;reference_id:string;request_id:string|null;expected_revision:string|number|null;expected_sha256:string|null}
const columns='doc_id,realm,folder_id,filename,mime_type,object_key,byte_size,sha256,owner_user_id,extraction_state,ocr_state,created_at::text,revision'
const versionColumns='doc_id,revision,filename,mime_type,sha256,byte_size,author_user_id,created_at::text,object_key,reference_id,request_id,expected_revision,expected_sha256'
function conflict(message:string):Error { return Object.assign(new Error(message),{name:'KnowledgeSourceConflictError'}) }
function file(row:Row):KnowledgeLibraryFile { return {docId:row.doc_id,realm:row.realm,folderId:row.folder_id,filename:row.filename,mimeType:row.mime_type,objectKey:row.object_key,byteSize:Number(row.byte_size),sha256:row.sha256,ownerUserId:row.owner_user_id,extractionState:row.extraction_state,ocrState:row.ocr_state,createdAt:row.created_at,revision:Number(row.revision),canEdit:true} }
function version(row:VersionRow):LibraryContentVersion {return {docId:row.doc_id,revision:Number(row.revision),filename:row.filename,mimeType:row.mime_type,sha256:row.sha256,byteSize:Number(row.byte_size),authorUserId:row.author_user_id,createdAt:row.created_at,objectKey:row.object_key,referenceId:row.reference_id}}
async function insertVersion(tx:pg.PoolClient,row:Row,reference:string,actor:string,request?:LibraryContentWrite) {
  await tx.query(`INSERT INTO knowledge_library_versions(realm,doc_id,revision,filename,mime_type,object_key,sha256,byte_size,reference_id,author_user_id,request_id,expected_revision,expected_sha256,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT(realm,doc_id,revision) DO NOTHING`,
  [row.realm,row.doc_id,row.revision,row.filename,row.mime_type,row.object_key,row.sha256,row.byte_size,reference,actor,request?.requestId??null,request?.expectedRevision??null,request?.expectedSha256??null,request?new Date().toISOString():row.created_at])
}
export class LibraryContentStore {
  constructor(private readonly deps:Deps) {}
  private async authorize(tx:pg.PoolClient,input:LibraryContentActor,access:'viewer'|'editor'):Promise<Row> {
    await this.deps.lockAcl(tx,input.realm)
    const row=(await tx.query<Row>(`SELECT ${columns} FROM knowledge_library_files WHERE realm=$1 AND doc_id=$2 FOR UPDATE`,[input.realm,input.docId])).rows[0]
    if(!row)throw conflict('资料已不存在，请刷新列表')
    if(!await this.deps.access({...input,userId:input.actorUserId,access},tx))throw forbidden('没有访问此资料正文的权限')
    return row
  }
  async save(input:LibraryContentWrite):Promise<KnowledgeLibraryFile> {
    if(!Number.isSafeInteger(input.expectedRevision)||input.expectedRevision<1||!Number.isSafeInteger(input.byteSize)||input.byteSize<0
      ||!/^\w[\w-]{0,127}$/u.test(input.docId)||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(input.requestId)||![input.sha256,input.expectedSha256].every(x=>/^[a-f0-9]{64}$/u.test(x)))throw new TypeError('保存版本或内容摘要无效')
    // Prepare expensive embeddings before locks, then re-check ACL and both
    // content/metadata versions within the atomic publication transaction.
    const vectors=input.chunks.length?await this.deps.embed(input.chunks.map(c=>c.text)):[]
    const tx=await this.deps.pool.connect()
    try {
      await tx.query('BEGIN')
      await this.deps.lockAcl(tx,input.realm)
      const source=await this.deps.lockSource(tx,input.docId)
      if(source&&source.realm!==input.realm)throw forbidden('资料不属于当前空间')
      const current=await this.authorize(tx,input,'editor')
      const replay=(await tx.query<VersionRow>(`SELECT ${versionColumns} FROM knowledge_library_versions WHERE realm=$1 AND doc_id=$2 AND request_id=$3`,[input.realm,input.docId,input.requestId])).rows[0]
      if(replay) {
        if(replay.sha256!==input.sha256||Number(replay.byte_size)!==input.byteSize||Number(replay.expected_revision)!==input.expectedRevision||replay.expected_sha256!==input.expectedSha256||replay.author_user_id!==input.actorUserId)throw conflict('保存请求标识已用于其他内容')
        if(Number(current.revision)!==Number(replay.revision))throw conflict('该次保存已完成，之后资料又发生更新；请重新读取')
        await tx.query('COMMIT');return file(current)
      }
      if(Number(current.revision)!==input.expectedRevision||current.sha256!==input.expectedSha256)throw conflict('资料已被其他人更新；草稿可保留，请读取最新版本后合并')
      if(current.filename!==input.filename||current.mime_type!==input.mimeType)throw conflict('资料格式或名称已变化，请重新读取')
      const prior=(await tx.query<{chunks:Array<{metadata?:{entities?:unknown}}>}>('SELECT chunks FROM knowledge_sources WHERE realm=$1 AND doc_id=$2',[input.realm,input.docId])).rows[0]
      const entities=[...new Set((prior?.chunks??[]).flatMap(chunk=>Array.isArray(chunk.metadata?.entities)?chunk.metadata.entities.filter((entity):entity is string=>typeof entity==='string'):[]))]
      const chunks=input.chunks.map(chunk=>({...chunk,metadata:{...chunk.metadata,...entities.length?{entities}:{}}}))
      const previous=(await tx.query<{reference_id:string}>('SELECT reference_id FROM knowledge_library_versions WHERE realm=$1 AND doc_id=$2 ORDER BY revision DESC LIMIT 1',[input.realm,input.docId])).rows[0]
      await insertVersion(tx,current,previous?.reference_id??input.docId,current.owner_user_id)
      const referenceId=libraryContentReference(input.docId,input.requestId)
      await registerKnowledgeStorage(tx,input.realm,referenceId,input.byteSize,input.objectKey)
      await pinManagedContent(tx,{realm:input.realm,kind:'knowledge-file',referenceId,objectKey:input.objectKey,sha256:input.sha256,byteSize:input.byteSize})
      const saved=(await tx.query<Row>(`UPDATE knowledge_library_files SET object_key=$3,sha256=$4,byte_size=$5,extraction_state=$6,ocr_state='not_needed',revision=revision+1 WHERE realm=$1 AND doc_id=$2 RETURNING ${columns}`,[input.realm,input.docId,input.objectKey,input.sha256,input.byteSize,input.extractionState])).rows[0]!
      await this.deps.writeSource(tx,{doc:{docId:input.docId,realm:input.realm,space:'library',title:saved.filename,sourceVersion:(source?.source_version??0)+1,embeddingModel:this.deps.embeddingModel},chunks},vectors)
      await insertVersion(tx,saved,referenceId,input.actorUserId,input)
      await tx.query('COMMIT');return file(saved)
    }catch(error){await tx.query('ROLLBACK');throw error}finally{tx.release()}
  }
  async versions(input:LibraryContentActor,revision?:number):Promise<LibraryContentVersion[]> {
    const tx=await this.deps.pool.connect()
    try {
      await tx.query('BEGIN'); const current=await this.authorize(tx,input,'viewer')
      const result=await tx.query<VersionRow>(`SELECT ${versionColumns} FROM knowledge_library_versions WHERE realm=$1 AND doc_id=$2 ${revision===undefined?'':'AND revision=$3'} ORDER BY revision DESC LIMIT 100`,[input.realm,input.docId,...revision===undefined?[]:[revision]])
      const output=result.rows.map(version)
      // Before its first edit, the original immutable upload is versioned in
      // existing metadata; reading history does not create a mutation.
      if((revision===undefined||revision===Number(current.revision))&&!output.some(v=>v.revision===Number(current.revision)))output.unshift({docId:current.doc_id,revision:Number(current.revision),filename:current.filename,mimeType:current.mime_type,sha256:current.sha256,byteSize:Number(current.byte_size),authorUserId:current.owner_user_id,createdAt:current.created_at,objectKey:current.object_key,referenceId:current.doc_id})
      await tx.query('COMMIT');return output
    }catch(error){await tx.query('ROLLBACK');throw error}finally{tx.release()}
  }
}
/** All history remains billed and pinned until the enclosing file is removed. */
export async function releaseLibraryVersions(tx:pg.PoolClient,realm:string,docId:string,currentKey:string):Promise<void> {
  const versions=(await tx.query<{reference_id:string;object_key:string}>('SELECT DISTINCT reference_id,object_key FROM knowledge_library_versions WHERE realm=$1 AND doc_id=$2',[realm,docId])).rows
  if(!versions.length)versions.push({reference_id:docId,object_key:currentKey})
  for(const item of versions) {
    await releaseKnowledgeStorage(tx,realm,item.reference_id)
    await releaseManagedContent(tx,{realm,kind:'knowledge-file',referenceId:item.reference_id,objectKey:item.object_key})
  }
}
