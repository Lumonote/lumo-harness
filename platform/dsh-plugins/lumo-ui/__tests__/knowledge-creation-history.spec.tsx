// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { KnowledgeCreationBar } from '../src/client/knowledge-creation.tsx'
import { installConversationHost, type ConversationHost } from '../src/client/conversation-host.ts'
import { consumeCreativeConversation } from '../src/client/creative-handoff.ts'
const record = { id: '00000000-0000-4000-8000-000000000001', realm: 'r', userId: 'u', title: '历史报告', sessionId: 'persisted-session', workspacePath: '/workspace', outputDirectory: 'outputs/report', sources: [], state: 'completed', versions: [{ version: 1, digest: 'a'.repeat(64), files: [{ role: 'source', path: 'outputs/report/source.md', bytes: 20, sha256: 'b'.repeat(64) }] }] }
let dispose: (() => void) | undefined
afterEach(() => { cleanup(); dispose?.(); vi.unstubAllGlobals(); history.replaceState({}, '', '/') })
function fixture() {
  let current: string | undefined
  const host = { sessions: { list: { getSnapshot: () => ({ ids: current ? [current] : [], current, byId: current ? { [current]: { id: current, cwd: '/workspace' } } : {} }) } }, uiWorkspace: { openSession: vi.fn((id: string) => { current = id }) }, layout: { selectPanel: vi.fn() } } as unknown as ConversationHost
  dispose = installConversationHost(host)
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('editor-identity')) return Response.json({ editorIdentity: 'identity' })
    if (url.endsWith('/resume')) return Response.json({ sessionId: record.sessionId, workspacePath: record.workspacePath })
    if (url.endsWith('/reconcile')) return Response.json({ record: { ...record, state: 'failed', error: '执行失败，旧版本保留' } })
    return Response.json({ records: [record] })
  }); vi.stubGlobal('fetch', fetch)
  render(<KnowledgeCreationBar selected={[]} clear={() => {}} remove={() => {}} />)
  return { host, fetch }
}
it('uses server history and opens a persisted session absent from the live list', async () => {
  const { host } = fixture()
  fireEvent.click(await screen.findByRole('button', { name: '历史报告 · 继续编辑' }))
  await waitFor(() => expect(host.uiWorkspace.openSession).toHaveBeenCalledWith('persisted-session'))
  let draft = ''; const submit = vi.fn()
  await consumeCreativeConversation({ sessionId: record.sessionId, getDraft: () => draft, setDraft: text => { draft = text }, submit })
  expect(draft).toContain(`创作跟踪 ID：${record.id}`); expect(submit).not.toHaveBeenCalled()
  expect(localStorage.length).toBe(0)
})
it('shows server failure after reconciliation while preserving immutable download links', async () => {
  fixture(); fireEvent.click(await screen.findByRole('button', { name: '核对成果' }))
  await screen.findByText('执行失败，旧版本保留')
  const link = screen.getByRole('link', { name: '可编辑源文件 · outputs/report/source.md' })
  expect(link.getAttribute('href')).toBe(`/lumo/api/creative-history/${record.id}/content?version=1&file=0`)
})
it('surfaces history failures without presenting a cached success', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('editor-identity') ? Response.json({ editorIdentity: 'identity' }) : Response.json({ error: '历史服务不可用' }, { status: 503 })))
  render(<KnowledgeCreationBar selected={[]} clear={() => {}} remove={() => {}} />)
  expect((await screen.findByRole('alert')).textContent).toContain('历史服务不可用')
  expect(screen.queryByRole('button', { name: '历史报告 · 继续编辑' })).toBeNull()
})
