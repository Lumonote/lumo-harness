// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installConversationHost, type ConversationHost } from '../src/client/conversation-host.ts'
import { consumeCreativeConversation, creativePrompt, creativeReceipts, refreshCreativeMaterials, resumeCreativeConversation, startCreativeConversation, type CreativeMaterials, type CreativeTarget } from '../src/client/creative-handoff.ts'

let dispose: (() => void) | undefined
beforeEach(() => vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
  const input = JSON.parse(init.body)
  return Response.json({ record: { ...input, state: 'preparing', projectId: 'real-project', realm: 'realm', userId: 'user', versions: [] } })
})))
afterEach(() => { dispose?.(); localStorage.clear(); history.replaceState({}, '', '/'); vi.unstubAllGlobals() })
const target: CreativeTarget = { project: { id: 'real-project', name: '客户调研' }, workspaceId: 'workspace', workspacePath: '/projects/research', sessionId: 'chat', outputDirectory: 'outputs/report' }
const materials: CreativeMaterials = { editorIdentity: 'identity', sources: [{ docId: 'doc-a', sourceVersion: 4, title: '调研', text: '资料中的内容', realm: 'realm', space: 'research', sha256: 'a'.repeat(64), excerpt: false }] }
function fixture() {
  let snapshot = { ids: ['chat'], current: 'chat', byId: { chat: { id: 'chat', cwd: target.workspacePath, retainedBy: { mainView: 1 } } } }
  const host = { sessions: { list: { getSnapshot: () => snapshot } }, uiWorkspace: { startSession: vi.fn(), openSession: vi.fn() }, layout: { selectPanel: vi.fn() } } as unknown as ConversationHost
  dispose = installConversationHost(host)
  let draft = ''
  const bridge = { sessionId: 'chat', getDraft: () => draft, setDraft: vi.fn((text: string) => { draft = text }), submit: vi.fn() }
  return { host, bridge, switchWorkspace: (cwd: string) => { snapshot = { ...snapshot, byId: { chat: { ...snapshot.byId.chat, cwd } } } } }
}
describe('creative conversation handoff', () => {
  it('rechecks excerpts within the originally selected knowledge spaces', async () => {
    const scoped = { ...materials, sources: [{ ...materials.sources[0]!, excerpt: true, query: '周报', spaces: ['team-reports'] }] }
    const fetch = vi.fn().mockResolvedValue(Response.json(scoped))
    vi.stubGlobal('fetch', fetch)
    await expect(refreshCreativeMaterials(scoped)).resolves.toEqual(scoped)
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ editorIdentity: materials.editorIdentity, sources: [{ docId: 'doc-a', sourceVersion: 4, text: '资料中的内容', query: '周报', spaces: ['team-reports'] }] })
  })
  it('sends the actual project and source version with an editable output manifest', async () => {
    const prompt = creativePrompt('生成报告', target, materials)
    expect(prompt).toContain('客户调研'); expect(prompt).toContain('real-project'); expect(prompt).toContain('/projects/research'); expect(prompt).toContain('outputs/report'); expect(prompt).toContain('sources.json'); expect(prompt).toContain('资料中的内容')
    expect(prompt).not.toContain('Lumo Desktop')
    const { bridge } = fixture()
    expect(await startCreativeConversation(prompt, target, materials, '资料报告', bridge)).toBe(true)
    expect(bridge.submit).toHaveBeenCalledOnce()
    expect(creativeReceipts('identity')[0]).toMatchObject({ sessionId: 'chat', projectId: 'real-project', sources: [{ docId: 'doc-a', sourceVersion: 4 }] })
  })
  it('delivers once after the composer remounts, retaining provenance', async () => {
    const { bridge, host } = fixture()
    expect(await startCreativeConversation('完整任务', target, materials, '报告', null)).toBe(true)
    expect(host.layout.selectPanel).toHaveBeenCalledWith(null)
    await Promise.all([consumeCreativeConversation(bridge), consumeCreativeConversation(bridge)])
    expect(bridge.setDraft).toHaveBeenCalledOnce(); expect(bridge.submit).toHaveBeenCalledOnce()
  })
  it('does not overwrite an existing draft or send to a different connection', async () => {
    const first = fixture(); first.bridge.setDraft('待发送草稿')
    await expect(startCreativeConversation('新任务', target, materials, '报告', first.bridge)).rejects.toThrow('未发送的草稿')
    expect(first.bridge.getDraft()).toBe('待发送草稿'); expect(first.bridge.submit).not.toHaveBeenCalled()
    await startCreativeConversation('新任务', target, materials, '报告', null); dispose?.()
    const second = fixture(); await consumeCreativeConversation(second.bridge)
    expect(second.bridge.submit).not.toHaveBeenCalled()
    expect(await startCreativeConversation('旧连接任务', target, materials, '报告', second.bridge, first.host)).toBe(false)
  })
  it('waits for the selected workspace and never hands off to another composer', async () => {
    const { bridge, switchWorkspace, host } = fixture(); switchWorkspace('/other')
    await startCreativeConversation('新任务', { ...target, sessionId: undefined } as unknown as CreativeTarget, materials, '报告', bridge)
    expect(host.uiWorkspace.startSession).toHaveBeenCalledWith('workspace')
    await consumeCreativeConversation(bridge); expect(bridge.submit).not.toHaveBeenCalled()
    switchWorkspace(target.workspacePath)
    await consumeCreativeConversation({ ...bridge, sessionId: 'other-chat' }); expect(bridge.submit).not.toHaveBeenCalled()
    await consumeCreativeConversation(bridge); expect(bridge.submit).toHaveBeenCalledOnce()
  })
  it('does not send when authoritative registration fails or draft changes while waiting', async () => {
    const { bridge } = fixture()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'storage down' }, { status: 503 })))
    await expect(startCreativeConversation('task', target, materials, '报告', bridge)).rejects.toThrow('storage down')
    expect(bridge.submit).not.toHaveBeenCalled()
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => { bridge.setDraft('new draft'); const input = JSON.parse(init.body); return Response.json({ record: { ...input, state: 'preparing' } }) }))
    await expect(startCreativeConversation('task', target, materials, '报告', bridge)).rejects.toThrow('草稿已变化')
    expect(bridge.getDraft()).toBe('new draft'); expect(bridge.submit).not.toHaveBeenCalled()
  })
  it('loads persisted history directly and prepares an unsent tracked revision', async () => {
    const { bridge, host } = fixture()
    await startCreativeConversation('task', target, materials, '报告', bridge)
    const record = creativeReceipts('identity')[0]!
    bridge.setDraft(''); bridge.submit.mockClear(); vi.mocked(fetch).mockClear()
    resumeCreativeConversation(record, host)
    expect(host.uiWorkspace.openSession).toHaveBeenCalledWith(record.sessionId)
    await consumeCreativeConversation(bridge)
    expect(bridge.getDraft()).toContain(`创作跟踪 ID：${record.id}`)
    expect(bridge.getDraft()).toContain('请按以下要求修改')
    expect(bridge.submit).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled()
  })
  it.each(['../escape', '/absolute', 'C:/outside', 'a/../../private', 'a' + String.fromCharCode(92) + '..', 'a' + String.fromCharCode(0)])('rejects output paths outside the workspace: %s', outputDirectory => {
    expect(() => creativePrompt('报告', { ...target, outputDirectory })).toThrow('相对路径')
  })
})
