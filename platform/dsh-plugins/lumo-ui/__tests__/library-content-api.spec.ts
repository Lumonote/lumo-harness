import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { api, type Config } from '../src/index.ts'
import { libraryEditorIdentity } from '../src/library-content-routes.ts'
import { blankLibraryDocument } from '../src/client/library-document-creation.tsx'

const bytes = Buffer.from('# 原文\n')
const sha = createHash('sha256').update(bytes).digest('hex')
const file = { docId: 'file-a', realm: 'r', folderId: null, filename: '报告.md', mimeType: 'text/markdown', objectKey: 'r/content/a', byteSize: bytes.length, sha256: sha, ownerUserId: 'u', extractionState: 'ready' as const, ocrState: 'not_needed' as const, createdAt: '2026-12-03T00:00:00Z', revision: 1 }
const config = { deploymentMode: 'standalone', realm: 'r', userId: 'u', roles: ['viewer'], middleware: [], clusterStatus: 'not_ready', identityAssertionSecret: '', controlPlaneToken: '', projectId: '', deptId: '' } as unknown as Config
const id = '11111111-2222-4333-8444-555555555555'
function fixture() {
  const knowledge = { query: vi.fn(), getLibraryFile: vi.fn(async () => file), canAccessLibraryFile: vi.fn(async () => true),
    saveLibraryContent: vi.fn(async (input) => ({ ...file, sha256: input.sha256, byteSize: input.byteSize, revision: 2, canEdit: true })),
    listLibraryVersions: vi.fn(async () => []), getLibraryVersion: vi.fn(async () => undefined), managedContentTransactions: true }
  const objects = { get: vi.fn(async () => ({ body: bytes })), putContent: vi.fn(async () => 'r/content/b'), managedContent: undefined as any }
  const call = async (method: string, path: string, body?: Buffer, headers: Record<string,string> = {}) => {
    const req = Object.assign(Readable.from(body === undefined ? [] : [body]), { method, url: path, headers: { 'x-lumo-editor-identity': libraryEditorIdentity(config), ...headers } })
    const result = { status: 0, body: undefined as any, headers: {} as Record<string,string> }
    const res = { setHeader(k:string,v:string) { result.headers[k]=v }, writeHead(status:number,h?:Record<string,string>) { result.status=status;Object.assign(result.headers,h) }, end(value?: Buffer|string) { const text=value?.toString();try { result.body=text?JSON.parse(text):undefined }catch { result.body=value } } }
    await api(config, knowledge as never, undefined, undefined, undefined, req as never, res as never, undefined, undefined, objects)
    return result
  }
  return { knowledge, objects, call }
}
describe('资料正文 API', () => {
  it('rejects a save bound to another actor before reserving content', async () => {
    const f=fixture()
    const result=await f.call('PUT','/lumo/api/knowledge/library/files/file-a/editor',bytes,{'x-lumo-editor-identity':'b'.repeat(64),'x-lumo-expected-revision':'1','x-lumo-expected-sha256':sha,'x-lumo-save-id':id})
    expect(result.status).toBe(401);expect(f.objects.putContent).not.toHaveBeenCalled();expect(f.knowledge.saveLibraryContent).not.toHaveBeenCalled()
  })
  it('读取编辑内容和当前版本，绝不公开内部对象地址', async () => {
    const f=fixture(), result=await f.call('GET','/lumo/api/knowledge/library/files/file-a/editor')
    expect(result.status).toBe(200)
    expect(result.body).toMatchObject({ file: { revision:1,sha256:sha,canEdit:true }, content:bytes.toString('base64') })
    expect(result.body.file).not.toHaveProperty('objectKey')
  })
  it('保存真实字节，只透传服务器身份和CAS，源码与文件使用同一写入', async () => {
    const f=fixture(), body=Buffer.from('# 新正文\n\n保存后用于检索')
    const result=await f.call('PUT','/lumo/api/knowledge/library/files/file-a/editor',body,{'x-lumo-expected-revision':'1','x-lumo-expected-sha256':sha,'x-lumo-save-id':id,'x-lumo-user':'forged'})
    expect(result.status).toBe(200)
    expect(f.knowledge.saveLibraryContent).toHaveBeenCalledWith(expect.objectContaining({realm:'r',actorUserId:'u',roles:['viewer'],isAdmin:false,docId:'file-a',expectedRevision:1,expectedSha256:sha,requestId:id,byteSize:body.length,chunks:[expect.objectContaining({text:body.toString()})]}))
  })
  it('只读用户与缺CAS不能预留对象或修改正文', async () => {
    const f=fixture()
    expect((await f.call('PUT','/lumo/api/knowledge/library/files/file-a/editor',bytes)).status).toBe(400)
    f.knowledge.canAccessLibraryFile.mockResolvedValue(false)
    expect((await f.call('GET','/lumo/api/knowledge/library/files/file-a/editor')).status).toBe(403)
    expect(f.objects.putContent).not.toHaveBeenCalled()
    expect(f.knowledge.saveLibraryContent).not.toHaveBeenCalled()
  })
  it.each(['docx','xlsx'] as const)('保存真实 %s 字节后可从同一文件重新读取', async format => {
    const f=fixture(), content=Buffer.from(await blankLibraryDocument(format)), current={...file,filename:`新文档.${format}`,byteSize:content.length,sha256:createHash('sha256').update(content).digest('hex')}
    f.knowledge.getLibraryFile.mockResolvedValue(current)
    f.objects.get.mockResolvedValue({body:content})
    f.knowledge.saveLibraryContent.mockImplementation(async input=>Object.assign(current,{objectKey:input.objectKey,byteSize:input.byteSize,sha256:input.sha256,revision:2,canEdit:true}))
    f.objects.putContent.mockImplementation(async (_realm:string,value:Buffer)=>{f.objects.get.mockResolvedValue({body:value});return 'r/content/new'})
    const result=await f.call('PUT','/lumo/api/knowledge/library/files/file-a/editor',content,{'x-lumo-expected-revision':'1','x-lumo-expected-sha256':current.sha256,'x-lumo-save-id':id})
    expect(result.status).toBe(200)
    const opened=await f.call('GET','/lumo/api/knowledge/library/files/file-a/editor')
    expect(opened.status).toBe(200);expect(Buffer.from(opened.body.content,'base64')).toEqual(content)
  })
  it('历史字节受当前权限和摘要检查，历史不会公开内部引用', async () => {
    const f=fixture(), version={...file,referenceId:'private-ref',authorUserId:'owner'}
    f.knowledge.getLibraryVersion.mockResolvedValue(version as never)
    const result=await f.call('GET','/lumo/api/knowledge/library/files/file-a/versions/1')
    expect(result.status).toBe(200);expect(result.body.version).not.toHaveProperty('objectKey');expect(result.body.version).not.toHaveProperty('referenceId')
    f.objects.get.mockImplementation(async()=>{f.knowledge.canAccessLibraryFile.mockResolvedValue(false);return {body:bytes}})
    expect((await f.call('GET','/lumo/api/knowledge/library/files/file-a/versions/1')).status).toBe(403)
    f.knowledge.canAccessLibraryFile.mockResolvedValue(true);f.objects.get.mockResolvedValue({body:Buffer.from('tampered')})
    expect((await f.call('GET','/lumo/api/knowledge/library/files/file-a/editor')).status).toBe(409)
  })
  it('发布HTML时返回服务端规范内容，损坏Office归类400', async () => {
    const f=fixture();f.knowledge.getLibraryFile.mockResolvedValue({...file,filename:'正文.html'})
    const headers={'x-lumo-expected-revision':'1','x-lumo-expected-sha256':sha,'x-lumo-save-id':id}
    const result=await f.call('PUT','/lumo/api/knowledge/library/files/file-a/editor',Buffer.from('<h2>标题</h2><script>bad()</script>'),headers)
    expect(result.status).toBe(200);expect(Buffer.from(result.body.content,'base64').toString()).toBe('<h2>标题</h2>')
    f.knowledge.getLibraryFile.mockResolvedValue({...file,filename:'正文.docx'})
    expect((await f.call('PUT','/lumo/api/knowledge/library/files/file-a/editor',Buffer.from('broken'),headers)).status).toBe(400)
  })
  it('提供白名单Word WASM资产，拒绝非白名单路径', async () => {
    const f=fixture(),asset=await f.call('GET','/lumo/api/document-assets/2.42.1/harfbuzz.wasm')
    expect(asset.status).toBe(200);expect(asset.headers['Content-Type']).toBe('application/wasm');expect(Buffer.isBuffer(asset.body)).toBe(true)
    expect((await f.call('GET','/lumo/api/document-assets/2.42.1/package.json')).status).toBe(404)
  })
  it.each([409,403,507,500])('明确拒绝%s才释放对象预留，未知提交结果保留可重试身份', async status => {
    const f=fixture(), abandon=vi.fn(async()=>true)
    f.objects.managedContent={put:vi.fn(async()=>({objectKey:'r/content/new'})),abandon}
    f.knowledge.saveLibraryContent.mockRejectedValue(status===409?Object.assign(new Error('conflict'),{name:'KnowledgeSourceConflictError'}):status===403?Object.assign(new Error('forbidden'),{code:'forbidden'}):Object.assign(new Error('failure'),{status}))
    const result=await f.call('PUT','/lumo/api/knowledge/library/files/file-a/editor',bytes,{'x-lumo-expected-revision':'1','x-lumo-expected-sha256':sha,'x-lumo-save-id':id})
    expect(result.status).toBe(status);expect(abandon).toHaveBeenCalledTimes(status===500?0:1)
    if(status!==500)expect(abandon).toHaveBeenCalledWith({realm:'r',kind:'knowledge-file',referenceId:`version-file-a-${id}`})
  })
})
