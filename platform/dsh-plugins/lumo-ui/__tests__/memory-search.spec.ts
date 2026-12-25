import { describe, expect, it, vi } from 'vitest'
import { searchProjectMemories } from '../src/memory-search.ts'
import { memoryContentDigest } from '../../../shared/seam-contracts/knowledge-memory.ts'

const principal = { realm: 'r', userId: 'alice', roles: ['manager'] }
const memory = (id: string, text = 'Nightly snapshots are retained for thirty days') => ({ id, realm: 'r', project_id: 'p', space_id: 's', task_id: 't', run_id: 'run', title: 'Retention policy', text, state: 'published', revision: 2, source_sha256: 'a'.repeat(64), reviewed_by: 'reviewer' })
const ok = (data: unknown) => ({ ok: true, status: 200, data })

describe('published memory hybrid search', () => {
  it('finds a synonym-only match through the semantic seam, then resolves the exact reference again', async () => {
    const m = memory('one'), calls: string[] = []
    const governance = vi.fn(async (path: string, method?: string, body?: Buffer) => {
      calls.push(path)
      if (method === 'POST') { expect(JSON.parse(body!.toString())).toEqual({ candidates: [{ id: 'one', revision: 2 }] }); return ok({ memories: [m] }) }
      return ok({ memories: [m], next_cursor: '' })
    })
    const rankMemories = vi.fn(async (identity, request) => { expect(identity).toEqual(principal); expect(request.text).toBe('backup expiration'); return [{ id: 'one', revision: 2, contentDigest: memoryContentDigest(m), score: .92 }] })
    const result = await searchProjectMemories({ principal, projectId: 'p', query: 'backup expiration', limit: 20, governance, rankMemories, signal: new AbortController().signal })
    expect(result.memories.map(m => m.id)).toEqual(['one'])
    expect(result.memories[0].retrieval.matched_by).toEqual(['semantic'])
    expect(result.memories[0].citation).toMatchObject({ memory_id: 'one', revision: 2, task_id: 't', source_sha256: 'a'.repeat(64) })
    expect(calls.at(-1)).toBe('/v1/projects/p/memories/resolve')
  })
  it('drops withdrawn, expired, revoked or changed candidates after ranking and ignores forged rank references', async () => {
    const m = memory('one')
    let resolves=0
    const governance = vi.fn(async (_path: string, method?: string) => method === 'POST' ? ok({ memories: ++resolves===1?[m]:[] }) : ok({ memories: [m], next_cursor: '' }))
    const rankMemories = vi.fn(async () => [{ id: 'one', revision: 2, contentDigest: memoryContentDigest(m), score: .9 }, { id: 'private', revision: 2, contentDigest: memoryContentDigest(m), score: 1 }])
    expect((await searchProjectMemories({ principal, projectId: 'p', query: 'backup', limit: 20, governance, rankMemories, signal: new AbortController().signal })).memories).toEqual([])
    expect(rankMemories).toHaveBeenCalledOnce()
  })
  it('does not send a body revoked during a multi-page scan to the embedding provider',async()=>{
    const m=memory('one'), rankMemories=vi.fn(async()=>[])
    const governance=vi.fn(async(_path:string,method?:string)=>method==='POST'?ok({memories:[]}):ok({memories:[m],next_cursor:''}))
    await searchProjectMemories({principal,projectId:'p',query:'backup',limit:20,governance,rankMemories,signal:new AbortController().signal})
    expect(rankMemories).not.toHaveBeenCalled()
  })
  it('follows filtered empty pages and explains potential conflicting assertions without choosing a winner', async () => {
    const a = memory('a'), b = memory('b', 'Nightly snapshots must not be retained beyond seven days')
    const governance = vi.fn(async (path: string, method?: string) => method === 'POST' ? ok({ memories: [a,b] }) : path.includes('cursor=next') ? ok({ memories: [a,b], next_cursor: '' }) : ok({ memories: [], next_cursor: 'next' }))
    const result = await searchProjectMemories({ principal, projectId: 'p', query: 'snapshots', taskId: 't', limit: 20, governance, signal: new AbortController().signal })
    expect(result.memories).toHaveLength(2)
    expect(result.conflicts).toEqual([expect.objectContaining({ memory_ids: ['a','b'], status: 'needs_authorized_review' })])
    expect(result.semantic_status).toBe('unavailable')
    expect(result.truncated).toBe(false)
  })
  it('marks bounded incomplete scans and rejects mismatched realm/project authority responses', async () => {
    let page = 0
    const governance = vi.fn(async (_path: string, method?: string) => method === 'POST' ? ok({ memories: [] }) : ok({ memories: [], next_cursor: `page${++page}` }))
    const result = await searchProjectMemories({ principal, projectId: 'p', query: 'snapshots', limit: 20, governance, signal: new AbortController().signal })
    expect(result.truncated).toBe(true)
    expect(page).toBe(10)
    await expect(searchProjectMemories({ principal, projectId: 'p', query: 'snapshots', limit: 20, governance: async () => ok({ memories: [{ ...memory('x'), realm: 'other' }], next_cursor: '' }), signal: new AbortController().signal })).rejects.toThrow('scope')
  })
  it.each([20,50])('reauthorizes all %s displayed candidates after later batches revoke an earlier hit', async (limit) => {
    const items = Array.from({ length: 101 }, (_, i) => memory(`memory-${String(i).padStart(3, '0')}`))
    const batches: string[][] = []
    let revoked = false
    const governance = async (path: string, method?: string, body?: Buffer) => {
      if (method !== 'POST') return ok({ memories: path.includes('cursor=second') ? items.slice(100) : items.slice(0,100), next_cursor: path.includes('cursor=second') ? '' : 'second' })
      const ids = (JSON.parse(body!.toString()).candidates as { id: string }[]).map(ref => ref.id)
      batches.push(ids)
      if (batches.length === 2) revoked = true
      return ok({ memories: items.filter(m => ids.includes(m.id) && (!revoked || m.id !== 'memory-000')) })
    }
    const result = await searchProjectMemories({ principal, projectId: 'p', query: 'snapshots', limit, governance, signal: new AbortController().signal })
    expect(revoked).toBe(true)
    expect(result.memories.some(m => m.id === 'memory-000')).toBe(false)
    expect(batches.at(-1)!.length).toBeLessThanOrEqual(50)
    expect(result.memories.every(m => batches.at(-1)!.includes(m.id))).toBe(true)
  })

  it('resolves each embedding batch immediately before use and skips a later revoked batch', async () => {
    const items = Array.from({ length: 26 }, (_, i) => memory(`memory-${i}`))
    let revoked = false
    const events: string[] = []
    const governance = async (_path: string, method?: string, body?: Buffer) => {
      if (method !== 'POST') return ok({ memories: items, next_cursor: '' })
      const ids = (JSON.parse(body!.toString()).candidates as { id: string }[]).map(ref => ref.id)
      events.push(`resolve:${ids.length}`)
      return ok({ memories: items.filter(m => ids.includes(m.id) && (!revoked || m.id !== 'memory-25')) })
    }
    const rankMemories = vi.fn(async (_identity, request) => {
      events.push(`embed:${request.candidates.length}`)
      expect(request.candidates.map(m => m.id)).not.toContain('memory-25')
      revoked = true
      return []
    })
    const result = await searchProjectMemories({ principal, projectId: 'p', query: 'snapshots', limit: 20, governance, rankMemories, signal: new AbortController().signal })
    expect(events.slice(0,3)).toEqual(['resolve:25','embed:25','resolve:1'])
    expect(rankMemories).toHaveBeenCalledOnce()
    expect(result.memories.some(m => m.id === 'memory-25')).toBe(false)
  })

})
