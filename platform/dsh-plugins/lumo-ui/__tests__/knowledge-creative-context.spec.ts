import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { handleKnowledgeCreativeRoutes } from '../src/knowledge-creative-routes.ts'
import { libraryEditorIdentity } from '../src/library-content-routes.ts'
import type { RequestIdentity } from '../src/identity.ts'

const identity = { realm: 'realm-a', userId: 'reader', roles: ['viewer'] } as RequestIdentity
const source = { doc: { docId: 'doc-a', realm: 'realm-a', title: '项目资料', space: 'research', sourceVersion: 3 }, chunks: [{ text: '已核对的资料正文' }] }
function fixture(admin = false) {
  const knowledge = { getSource: vi.fn().mockResolvedValue(source), query: vi.fn().mockResolvedValue([]), getLibraryFile: vi.fn().mockResolvedValue({ docId: 'doc-a' }), canAccessLibraryFile: vi.fn().mockResolvedValue(true) }
  const run = async (sources: unknown, extra: Record<string, unknown> = {}) => {
    let status = 0, body: any
    const request = Object.assign(Readable.from([]), { method: 'POST', url: '/lumo/api/knowledge/creative-context', headers: {} })
    await handleKnowledgeCreativeRoutes(request as never, { setHeader: vi.fn() } as never, { identity, knowledge, isAdmin: admin, local: false, readJson: async () => ({ sources, ...extra }), writeJson: (_res, code, value) => { status = code; body = value } })
    return { status, body }
  }
  return { knowledge, run }
}
const ref = { docId: 'doc-a', sourceVersion: 3 }
describe('versioned creative materials', () => {
  it('reads the authorized source and returns a fingerprint and digest without trusting client text', async () => {
    const { knowledge, run } = fixture()
    const response = await run([{ ...ref, text: 'forged', realm: 'foreign' }, ref])
    expect(response.status).toBe(200)
    expect(response.body.editorIdentity).toBe(libraryEditorIdentity(identity))
    expect(response.body.sources[0]).toMatchObject({ ...ref, realm: identity.realm, text: '已核对的资料正文', excerpt: false })
    expect(response.body.sources[0].sha256).toMatch(/^[a-f0-9]{64}$/u)
    expect(knowledge.getSource).toHaveBeenCalledWith('doc-a', 'realm-a')
    expect(knowledge.canAccessLibraryFile).toHaveBeenCalledWith(expect.objectContaining({ userId: 'reader', realm: 'realm-a', isAdmin: false }))
  })
  it('refuses old versions and rechecks access after reading the source', async () => {
    const { knowledge, run } = fixture()
    expect((await run([{ ...ref, sourceVersion: 2 }])).status).toBe(409)
    knowledge.canAccessLibraryFile.mockReset().mockResolvedValueOnce(true).mockResolvedValue(false)
    expect((await run([ref])).status).toBe(403)
  })
  it('does not disclose content to unauthorized readers or after an identity switch', async () => {
    const { knowledge, run } = fixture()
    knowledge.canAccessLibraryFile.mockResolvedValue(false)
    expect((await run([ref])).status).toBe(403)
    expect(knowledge.getSource).not.toHaveBeenCalled()
    expect((await run([ref], { editorIdentity: 'old-identity' })).status).toBe(401)
  })
  it('reauthorizes exact retrieval excerpts without granting source management access', async () => {
    const { knowledge, run } = fixture()
    const hit = { ...ref, text: '检索片段', query: '政策内容', spaces: ['policies'] }
    knowledge.query.mockResolvedValue([hit]); knowledge.canAccessLibraryFile.mockResolvedValue(false)
    const response = await run([hit])
    expect(response.status).toBe(200)
    expect(response.body.sources[0]).toMatchObject({ excerpt: true, text: hit.text, spaces: ['policies'] })
    expect(knowledge.getSource).not.toHaveBeenCalled()
    expect(knowledge.query).toHaveBeenCalledWith(expect.objectContaining({ realm: identity.realm, userId: identity.userId, roles: identity.roles, scope: 'published', topK: 20, spaces: ['policies'] }))
    expect((await run([{ ...hit, text: 'forged' }])).status).toBe(409)
    knowledge.query.mockResolvedValue([])
    expect((await run([hit])).status).toBe(409)
  })
  it('rejects invalid counts, identity confusion and oversized sources', async () => {
    const { knowledge, run } = fixture(true)
    for (const refs of [[], Array(21).fill(ref), [{ ...ref, sourceVersion: 0 }], [{ ...ref, docId: '../private' }]]) expect((await run(refs)).status).toBe(400)
    knowledge.getSource.mockResolvedValue({ ...source, doc: { ...source.doc, realm: 'foreign' } })
    expect((await run([ref])).status).toBe(409)
    knowledge.getSource.mockResolvedValue({ ...source, chunks: [{ text: 'x'.repeat(200001) }] })
    expect((await run([ref])).status).toBe(413)
  })
})
