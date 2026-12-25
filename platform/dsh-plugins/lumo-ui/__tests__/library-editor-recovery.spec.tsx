// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { LibraryContentEditor } from '../src/client/library-content-editor.tsx'
import { readEditorCopy, saveEditorCopy } from '../src/client/library-editor-recovery.ts'
import { workbenchTimings } from '../src/client/workbench-timing.ts'

const editorIdentity = 'b'.repeat(64)
const file = { docId: 'draft-a', filename: 'test.md', realm: 't', folderId: null, extractionState: 'ready', ocrState: 'ready', mimeType: 'text/markdown', revision: 2,
  sha256: 'a'.repeat(64), canEdit: true, ownerUserId: 'author', byteSize: 5, createdAt: '2026-12-22' }
const original = { editorIdentity, file, content: btoa('first') }
const draft = new TextEncoder().encode('未发布的修改')
const show = (request: (path: string, init?: RequestInit) => Promise<unknown>) =>
  render(<LibraryContentEditor docId={file.docId} request={request} onClose={() => {}} onSaved={() => {}} />)
const backup = () => fireEvent.click(screen.getByLabelText(/临时备份草稿/))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  sessionStorage.clear()
})

it('backs up only with consent and waits for explicit recovery on the next mount', async () => {
  const request = vi.fn(async () => original)
  const first = show(request)
  const input = await screen.findByLabelText('Markdown 正文')
  await screen.findByText(/打开用时/)
  expect(workbenchTimings().some(({ stage }) => stage === 'textReady')).toBe(true)
  fireEvent.change(input, { target: { value: 'private' } })
  expect(sessionStorage.length).toBe(0)
  backup()
  fireEvent.change(input, { target: { value: 'latest' } })
  await waitFor(() => expect(sessionStorage.length).toBe(1), { timeout: 3500 })
  first.unmount()
  show(request)
  fireEvent.click(await screen.findByText('恢复草稿'))
  expect((await screen.findByLabelText('Markdown 正文') as HTMLTextAreaElement).value).toBe('latest')
  expect(request.mock.calls.flat().some((value: any) => value?.method === 'PUT')).toBe(false)
  backup()
  expect(sessionStorage.length).toBe(0)
}, 15_000)

it('allows a mismatched revision to be downloaded, never silently re-applied', async () => {
  saveEditorCopy(original, draft)
  show(async () => ({ ...original, file: { ...file, revision: 3 } }))
  await screen.findByText(/版本已变化/)
  expect(screen.queryByText('恢复草稿')).toBeNull()
  fireEvent.click(screen.getByText('丢弃备份，打开原文'))
  expect((await screen.findByLabelText('Markdown 正文') as HTMLTextAreaElement).value).toBe('first')
  expect(sessionStorage.length).toBe(0)
})

it('recovers a lost receipt with the exact pending identity, bytes and revision', async () => {
  const puts: RequestInit[] = []
  const request = async (_: string, init?: RequestInit) => {
    if (init?.method !== 'PUT') return original
    puts.push(init)
    if (puts.length === 1) throw Error('offline')
    return { editorIdentity, file: { ...file, revision: 3, sha256: 'c'.repeat(64) } }
  }
  const first = show(request)
  await screen.findByText(/打开用时/)
  backup()
  fireEvent.change(screen.getByLabelText('Markdown 正文'), { target: { value: 'unsure' } })
  fireEvent.click(screen.getByText('保存并更新检索'))
  await screen.findByText('重试本次保存')
  first.unmount()
  show(request)
  fireEvent.click(await screen.findByText('恢复草稿'))
  const retry = await screen.findByText('重试本次保存') as HTMLButtonElement
  await waitFor(() => expect(retry.disabled).toBe(false))
  expect((screen.getByLabelText('Markdown 正文') as HTMLTextAreaElement).disabled).toBe(true)
  fireEvent.click(retry)
  await screen.findByText(/已保存 v3/)
  expect(puts).toHaveLength(2)
  expect(puts[1]!.headers).toEqual(puts[0]!.headers)
  // The text encoder and jsdom atob allocate typed arrays in different realms.
  expect(Array.from(puts[1]!.body as Uint8Array)).toEqual(Array.from(puts[0]!.body as Uint8Array))
  expect(sessionStorage.length).toBe(0)
})

it('does not drop an in-memory edit when a replacement request fails', async () => {
  let offline = false
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  show(async path => {
    if (offline && path.endsWith('/editor')) throw Error('文档读取中断')
    return original
  })
  fireEvent.change(await screen.findByLabelText('Markdown 正文'), { target: { value: 'keep me' } })
  offline = true
  fireEvent.click(screen.getByText('读取最新版本'))
  await screen.findByText('文档读取中断')
  expect((screen.getByLabelText('Markdown 正文') as HTMLTextAreaElement).value).toBe('keep me')
  expect((screen.getByText('保存并更新检索') as HTMLButtonElement).disabled).toBe(false)
})

it('drops mismatched actors, readonly grants, expired and invalid copies', () => {
  saveEditorCopy(original, draft)
  expect(readEditorCopy({ ...original, editorIdentity: 'd'.repeat(64) })).toBeNull()
  saveEditorCopy(original, draft)
  expect(readEditorCopy({ ...original, file: { ...file, canEdit: false } })).toBeNull()
  saveEditorCopy(original, draft)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * 3600_000)
  expect(readEditorCopy(original)).toBeNull()
  saveEditorCopy(original, draft)
  sessionStorage.setItem(sessionStorage.key(0)!, 'corrupt JSON')
  expect(readEditorCopy(original)).toBeNull()
  expect(sessionStorage.length).toBe(0)
})

it('surfaces unavailable storage and leaves the current draft editable', async () => {
  show(async () => original)
  await screen.findByText(/打开用时/)
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('quota') })
  backup()
  const input = screen.getByLabelText('Markdown 正文') as HTMLTextAreaElement
  fireEvent.change(input, { target: { value: 'quota' } })
  await screen.findByText(/未能备份/, {}, { timeout: 3500 })
  expect(input.value).toBe('quota')
  expect(input.disabled).toBe(false)
})
