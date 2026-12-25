import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectedMemoryHandlers } from '../src/connected-memory-tools.ts'
import type { HandlerContext } from '../../dual-plugins/src/index.ts'
import { connectedTaskProjectScope } from '../src/connected-task-scope.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'lumo-memory-tools-')); dirs.push(root)
  const commonDir = join(root, '.git'); mkdirSync(commonDir)
  const identity = { realm: 'local', userId: 'alice', roles: ['user'] }
  const binding = { enabled: true, realm: 'org-a', userId: 'remote-a', projectId: 'p', workspaceRoot: root, snapshot: { commonDir } }
  const get = vi.fn(() => ({ cwd: root })), authorize = vi.fn(async () => ({ realm: 'org-a', userId: 'remote-a' }))
  const forward = vi.fn(async () => ({ status: 200, body: Buffer.from(JSON.stringify({ memories: [{ id: 'm', source_sha256: 'f'.repeat(64) }] })) }))
  const list = vi.fn(() => [structuredClone(binding)])
  const handlers = connectedMemoryHandlers({ identity, engines: { host: { get } }, projects: { list, authorize }, servers: { forward } } as unknown as Parameters<typeof connectedMemoryHandlers>[0])
  const context = { caller: { realm: 'local', userId: 'alice', sessionRef: 's', channel: 'acp' }, signal: new AbortController().signal } as HandlerContext
  return { root, binding, get, list, authorize, forward, handlers, context, args: { connection_id: 'a'.repeat(64), project_id: 'p' } }
}
describe('project memory across managed tools', () => {
  it('binds lookup to the current local session/workspace and rechecks project authority', async () => {
    const f = fixture()
    expect(await f.handlers.project_memory_query!({ ...f.args, query: 'architecture' }, f.context)).toMatchObject({ memories: [{ id: 'm' }] })
    expect(f.forward.mock.calls[0]).toEqual(expect.arrayContaining(['/lumo/api/projects/p/memories/search?q=architecture&limit=20']))
    f.authorize.mockRejectedValue(new Error('revoked'))
    await expect(f.handlers.project_memory_query!(f.args, f.context)).rejects.toThrow('revoked')
    expect(f.forward).toHaveBeenCalledTimes(1)
  })
  it('rejects other users, missing sessions, unbound projects and unrelated workspaces', async () => {
    const f = fixture()
    await expect(f.handlers.project_memory_query!(f.args, { ...f.context, caller: { ...f.context.caller, userId: 'bob' } })).rejects.toThrow('已验证')
    await expect(f.handlers.project_memory_query!({ ...f.args, project_id: 'other' }, f.context)).rejects.toThrow('授权')
    const other = join(f.root, 'other'); mkdirSync(other); f.get.mockReturnValue({ cwd: other })
    await expect(f.handlers.project_memory_query!(f.args, f.context)).rejects.toThrow('工作区')
    expect(f.forward).not.toHaveBeenCalled()
  })
  it('proposes only candidate text and provenance fields, never self-publishes or forwards caller identities', async () => {
    const f = fixture()
    await f.handlers.project_memory_propose!({ ...f.args, task_id: 't', run_id: 'r', space_id: 'space', title: 'Fact', text: 'Candidate', state: 'published', user_id: 'admin', reviewed_by: 'forged' }, f.context)
    const body = JSON.parse((f.forward.mock.calls[0] as unknown as unknown[])[4]!.toString())
    expect(body).toEqual({ task_id: 't', run_id: 'r', space_id: 'space', title: 'Fact', text: 'Candidate', request_key: expect.stringMatching(/^tool-memory:[a-f0-9]{64}$/u) })
  })
  it('keeps the same candidate request key after an unknown response without reusing it for changed evidence', async () => {
    const f = fixture(), input = { ...f.args, task_id: 't', run_id: 'r', space_id: 'space', title: 'Fact', text: 'Candidate' }
    f.forward.mockRejectedValueOnce(new Error('response lost'))
    await expect(f.handlers.project_memory_propose!(input, f.context)).rejects.toThrow('response lost')
    await f.handlers.project_memory_propose!(input, f.context)
    await f.handlers.project_memory_propose!({ ...input, text: 'Corrected candidate' }, f.context)
    const bodies = (f.forward.mock.calls as unknown as unknown[][]).map(call => JSON.parse(call[4]!.toString()))
    expect(bodies[0]).toEqual(bodies[1])
    expect(bodies[2].request_key).not.toBe(bodies[0].request_key)
    await f.handlers.project_memory_propose!({ ...input, request_key: 'reviewed-new-draft' }, f.context)
    expect(JSON.parse((f.forward.mock.calls as unknown as unknown[][])[3]![4]!.toString()).request_key).toBe('reviewed-new-draft')
    await expect(f.handlers.project_memory_propose!({ ...input, request_key: ' ' }, f.context)).rejects.toThrow('候选请求键')
    expect(f.forward).toHaveBeenCalledTimes(4)
  })
  it('does not return stale shared content after cancellation or server rejection', async () => {
    const f = fixture(); f.forward.mockResolvedValue({ status: 403, body: Buffer.from('{}') })
    await expect(f.handlers.project_memory_query!(f.args, f.context)).rejects.toThrow('403')
    const abort = new AbortController(); abort.abort()
    await expect(f.handlers.project_memory_query!(f.args, { ...f.context, signal: abort.signal })).rejects.toThrow()
    expect(f.forward).toHaveBeenCalledTimes(1)
  })
  it('isolates identical remote project IDs in the same repository by their connected task scopes', async () => {
    const f = fixture(), cwd = join(f.binding.snapshot.commonDir, 'lumo-workflows', 'task', 'worktree')
    mkdirSync(cwd, { recursive: true }); f.get.mockReturnValue({ cwd })
    const context = { ...f.context, caller: { ...f.context.caller, projectId: connectedTaskProjectScope(f.args.connection_id, 'p') } }
    expect(await f.handlers.project_memory_query!(f.args, context)).toMatchObject({ memories: [{ id: 'm' }] })
    await expect(f.handlers.project_memory_query!({ ...f.args, connection_id: 'b'.repeat(64) }, context)).rejects.toThrow('工作区')
    expect(f.forward).toHaveBeenCalledTimes(1)
  })
  it('drops a memory response when local binding consent is removed during its retrieval', async () => {
    const f = fixture()
    f.forward.mockImplementation(async () => { f.binding.enabled = false; return { status: 200, body: Buffer.from('{"memories":[{"text":"private fact"}]}') } })
    await expect(f.handlers.project_memory_query!(f.args, f.context)).rejects.toThrow('授权')
  })
  it.each(['project_memory_query', 'project_memory_propose', 'project_collaboration_context'])('rechecks local consent after server authority lookup for %s', async name => {
    const f = fixture()
    f.authorize.mockImplementation(async () => { f.list.mockReturnValue([]); return { realm: 'org-a', userId: 'remote-a' } })
    const result = f.handlers[name]!({ ...f.args, task_id: 't', run_id: 'r', space_id: 'space', title: 'Fact', text: 'Candidate' }, f.context)
    if (name === 'project_collaboration_context') await expect(result).resolves.toEqual({ projects: [] })
    else await expect(result).rejects.toThrow('撤销或变化')
    expect(f.forward).not.toHaveBeenCalled()
  })
})
