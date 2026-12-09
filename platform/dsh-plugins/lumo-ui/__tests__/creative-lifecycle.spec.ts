import { afterEach, describe, expect, it, vi } from 'vitest'
import { rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { CreativeLifecycle, readCreativeFile, readCreativeSession, validCreativePath } from '../src/creative-lifecycle.ts'
import { creativeFixture, creativeIdentity as identity, memoryCreativeUnit } from './fixtures/creative-lifecycle.ts'

const roots: string[] = []
async function fixture() { const value = await creativeFixture(); roots.push(value.cwd); return value }
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
describe('durable creative lifecycle', () => {
  it('starts with server-owned preparing state, authentic cwd and retry identity', async () => {
    const f = await fixture(), first = await f.service.start(identity, f.input)
    expect(first).toMatchObject({ state: 'preparing', realm: 'realm', userId: 'user', projectId: 'project', baseSeq: -1, versions: [] })
    expect(await f.service.start(identity, f.input)).toEqual(first)
    await expect(f.service.start(identity, { ...f.input, title: 'different' })).rejects.toThrow('重试')
    await expect(f.service.start(identity, { ...f.input, id: randomUUID(), workspacePath: '/tmp' })).rejects.toThrow('工作区')
  })
  it('ignores pre-existing and untracked events; observes actual execution automatically', async () => {
    const f = await fixture(); f.startTurn(); f.endTurn(); await f.service.start(identity, f.input)
    await f.files(); expect((await f.service.reconcile(identity, f.input.id)).state).toBe('preparing')
    f.startTurn(randomUUID(), 2); f.endTurn('completed', 2)
    expect((await f.service.reconcile(identity, f.input.id)).state).toBe('preparing')
    f.startTurn(f.input.id, 3); await f.service.observeSession(f.input.sessionId)
    expect((await f.service.get(identity, f.input.id)).state).toBe('running')
    f.endTurn('completed', 3); await f.service.observeSession(f.input.sessionId)
    expect((await f.service.get(identity, f.input.id)).state).toBe('completed')
  })
  it('persists grouped immutable versions, hashes and files across service restart', async () => {
    const f = await fixture(); await f.service.start(identity, f.input); await f.files(); f.startTurn(); f.endTurn()
    const v1 = await f.service.reconcile(identity, f.input.id)
    expect(v1.state).toBe('completed'); expect(v1.versions[0]?.files.map(file => file.role)).toEqual(['source', 'preview', 'export'])
    expect(await f.service.reconcile(identity, f.input.id)).toEqual(v1)
    await f.files('second'); f.startTurn(f.input.id, 2); f.endTurn('completed', 2)
    const v2 = await f.service.reconcile(identity, f.input.id); expect(v2.versions).toHaveLength(2)
    expect(v2.versions[1]?.digest).not.toBe(v1.versions[0]?.digest)
    await f.service.close()
    const reopened = new CreativeLifecycle(f.unit, f.snapshot, () => f.attachments)
    expect(await reopened.list(identity)).toEqual([v2])
    expect((await reopened.content(identity, f.input.id, 1, 0)).body.toString()).toBe('source.md: first')
    expect((await reopened.content(identity, f.input.id, 2, 0)).body.toString()).toBe('source.md: second')
    f.startTurn(f.input.id, 3); f.endTurn('completed', 3)
    expect((await reopened.reconcile(identity, f.input.id)).versions).toHaveLength(2)
  })
  it.each(['error', 'aborted', 'cancelled'])('never completes a %s turn even with valid files', async kind => {
    const f = await fixture(); await f.service.start(identity, f.input); await f.files(); f.startTurn(); f.endTurn(kind)
    const failed = await f.service.reconcile(identity, f.input.id); expect(failed.state).toBe('failed'); expect(failed.versions).toEqual([])
    await f.files('edited without a successful execution')
    expect(await f.service.reconcile(identity, f.input.id)).toEqual(failed)
  })
  it('retains old versions on failed edits and ignores unrelated later work', async () => {
    const f = await fixture(); await f.service.start(identity, f.input); await f.files(); f.startTurn(); f.endTurn()
    const completed = await f.service.reconcile(identity, f.input.id)
    f.emit('turn/start', { turn: 2 }); f.emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'unrelated task' }] }); f.endTurn('error', 2)
    expect(await f.service.reconcile(identity, f.input.id)).toEqual(completed)
    f.startTurn(f.input.id, 3); f.endTurn('error', 3)
    const failed = await f.service.reconcile(identity, f.input.id); expect(failed.state).toBe('failed'); expect(failed.versions).toEqual(completed.versions)
  })
  it('requires a successful tool inside the matching started and completed turn', async () => {
    const f = await fixture(); await f.service.start(identity, f.input); await f.files(); f.startTurn(); f.endTurn('completed', 1, false)
    expect((await f.service.reconcile(identity, f.input.id)).state).toBe('failed')
  })
  it.each([{ creationId: 'forged' }, { artifacts: [{ role: 'source', path: 'source.md' }] }, { artifacts: [{ role: 'source', path: '../private' }, { role: 'preview', path: 'preview.html' }, { role: 'export', path: 'export.txt' }] }])('rejects false or incomplete file manifests: %o', async patch => {
    const f = await fixture(); await f.service.start(identity, f.input); await f.files('first', patch); f.startTurn(); f.endTurn()
    const record = await f.service.reconcile(identity, f.input.id); expect(record.state).toBe('failed'); expect(record.versions).toEqual([])
  })
  it.each(['../outside', '/absolute', 'C:/private', 'safe/../escape', 'safe\\escape', '.git/config', 'a//b', 'a/./b'])('rejects non-contained paths: %s', path => { expect(validCreativePath(path)).toBe(false) })
  it('rejects leaf and parent symlinks, empty and oversized files', async () => {
    const f = await fixture(); await f.files(); const directory = join(f.cwd, f.input.outputDirectory)
    await symlink(join(directory, 'source.md'), join(f.cwd, 'linked.md'))
    await symlink(directory, join(f.cwd, 'linked-dir'))
    await expect(readCreativeFile(f.cwd, 'linked.md', 1024)).rejects.toThrow('链接')
    await expect(readCreativeFile(f.cwd, 'linked-dir/source.md', 1024)).rejects.toThrow('链接')
    await expect(readCreativeFile(f.cwd, `${f.input.outputDirectory}/source.md`, 1)).rejects.toThrow('超限')
    await writeFile(join(directory, 'empty'), '')
    await expect(readCreativeFile(f.cwd, `${f.input.outputDirectory}/empty`, 1024)).rejects.toThrow('为空')
  })
  it('fails closed on attachment errors and detects archived content tampering', async () => {
    const f = await fixture(); await f.service.start(identity, f.input); await f.files(); f.startTurn(); f.endTurn()
    const failedStorage = new CreativeLifecycle(f.unit, f.snapshot, () => ({ ...f.attachments, saveFile: async () => { throw new Error('storage unavailable') } }))
    expect((await failedStorage.reconcile(identity, f.input.id)).state).toBe('failed')
    f.startTurn(f.input.id, 2); f.endTurn('completed', 2)
    const record = await f.service.reconcile(identity, f.input.id)
    await writeFile(join(f.cwd, 'attachments', record.versions[0]!.files[0]!.attachment.attachmentId), 'tampered')
    await expect(f.service.content(identity, f.input.id, 1, 0)).rejects.toThrow('验证失败')
  })
  it('isolates realm, user and project and requires CAS in cluster mode', async () => {
    const f = await fixture(); await f.service.start(identity, f.input)
    for (const alternate of [{ ...identity, realm: 'other' }, { ...identity, userId: 'other' }, { ...identity, projectId: 'other' }]) {
      expect(await f.service.list(alternate)).toEqual([]); await expect(f.service.get(alternate, f.input.id)).rejects.toThrow('不存在')
    }
    const noCAS = memoryCreativeUnit(); delete noCAS.compareAndSetRecord
    expect(() => new CreativeLifecycle(noCAS, f.snapshot, () => f.attachments, true)).toThrow('atomic CAS')
    const rejectCAS = { ...f.unit, compareAndSetRecord: async () => false }
    await expect(new CreativeLifecycle(rejectCAS, f.snapshot, () => f.attachments, true).start(identity, { ...f.input, id: randomUUID() })).rejects.toThrow('已更新')
  })
  it('does not commit a filesystem capture when session events change during verification', async () => {
    const f = await fixture(); await f.service.start(identity, f.input); await f.files(); f.startTurn(); f.endTurn()
    const attachments = { ...f.attachments, saveFile: async (input: Parameters<typeof f.attachments.saveFile>[0]) => {
      f.emit('user/message', { content: [{ type: 'text', text: 'new task' }] }); return f.attachments.saveFile(input)
    } }
    await expect(new CreativeLifecycle(f.unit, f.snapshot, () => attachments).reconcile(identity, f.input.id)).rejects.toThrow('仍在变化')
    expect((await f.service.get(identity, f.input.id)).versions).toEqual([])
  })
  it('reads a non-live persisted session through the public read handle and closes it', async () => {
    const close = vi.fn(), read = vi.fn().mockResolvedValue({ events: [] }), open = vi.fn().mockResolvedValue({ header: { cwd: '/workspace' }, read, close })
    const ctx = { get: (key: string) => key === 'sessions' ? { get: () => undefined } : { open } }
    expect(await readCreativeSession(ctx as any, 'persisted')).toEqual({ cwd: '/workspace', events: [] })
    expect(open).toHaveBeenCalledWith('persisted', 'read'); expect(close).toHaveBeenCalledOnce()
  })
})
