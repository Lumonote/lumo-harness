// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { LibraryContentEditor } from '../src/client/library-content-editor.tsx'
import { ApiError } from '../src/client/api.ts'
import { loadWorkbook, saveWorkbook } from '../src/client/library-workbook.ts'
import ExcelJS from 'exceljs'
const file = { docId: 'file-a', realm: 'r', filename: '正文.md', mimeType: 'text/markdown', revision: 1, sha256: 'a'.repeat(64), canEdit: true }
const body = (text: string) => btoa(unescape(encodeURIComponent(text)))
afterEach(cleanup)
it('saves edited Markdown bytes and reloads the persisted new revision', async () => {
  let text = '# 原文', revision = 1
  const request = vi.fn(async (_path: string, init?: RequestInit): Promise<any> => {
    if (init?.method === 'PUT') { text = new TextDecoder().decode(init.body as Uint8Array); revision++; return { editorIdentity: 'a'.repeat(64), file: { ...file, revision, sha256: 'b'.repeat(64) } } }
    return { editorIdentity: 'a'.repeat(64), file: { ...file, revision, sha256: revision === 1 ? file.sha256 : 'b'.repeat(64) }, content: body(text) }
  })
  const saved = vi.fn(); const { unmount } = render(<LibraryContentEditor docId="file-a" request={request} onClose={() => {}} onSaved={saved} />)
  fireEvent.change(await screen.findByLabelText('Markdown 正文'), { target: { value: '# 已编辑' } })
  fireEvent.click(screen.getByRole('button', { name: '保存并更新检索' }))
  await waitFor(() => expect(saved).toHaveBeenCalled())
  expect(text).toBe('# 已编辑')
  unmount(); render(<LibraryContentEditor docId="file-a" request={request} onClose={() => {}} onSaved={saved} />)
  expect((await screen.findByLabelText('Markdown 正文') as HTMLTextAreaElement).value).toBe('# 已编辑')
})
it('retries a lost response with the same immutable bytes and request id', async () => {
  const writes: RequestInit[] = []
  const request = vi.fn(async (_path: string, init?: RequestInit): Promise<any> => {
    if (init?.method === 'PUT') { writes.push(init); if (writes.length === 1) throw new Error('连接中断'); return { editorIdentity: 'a'.repeat(64), file: { ...file, revision: 2, sha256: 'b'.repeat(64) } } }
    return { editorIdentity: 'a'.repeat(64), file, content: body('draft') }
  })
  render(<LibraryContentEditor docId="file-a" request={request} onClose={() => {}} onSaved={() => {}} />)
  fireEvent.change(await screen.findByLabelText('Markdown 正文'), { target: { value: 'changed' } })
  fireEvent.click(screen.getByText('保存并更新检索'))
  fireEvent.click(await screen.findByText('重试本次保存'))
  await waitFor(() => expect(writes).toHaveLength(2))
  expect(writes[1]!.headers).toEqual(writes[0]!.headers)
  expect(writes[1]!.body).toEqual(writes[0]!.body)
})
it('keeps a conflicting draft and blocks publication until the latest version is loaded', async () => {
  const request = vi.fn(async (_path: string, init?: RequestInit): Promise<any> => { if (init?.method === 'PUT') throw new ApiError(409, '他人已修改', 'conflict'); return { editorIdentity: 'a'.repeat(64), file, content: body('draft') } })
  render(<LibraryContentEditor docId="file-a" request={request} onClose={() => {}} onSaved={() => {}} />)
  fireEvent.change(await screen.findByLabelText('Markdown 正文'), { target: { value: 'my draft' } })
  fireEvent.click(screen.getByText('保存并更新检索'))
  await screen.findByText(/他人已修改/)
  expect((screen.getByLabelText('Markdown 正文') as HTMLTextAreaElement).value).toBe('my draft')
  expect((screen.getByText('保存并更新检索') as HTMLButtonElement).disabled).toBe(true)
})
it('saves the active Excel input with Ctrl+S before the cell loses focus', async () => {
  const book = new ExcelJS.Workbook(); book.addWorksheet('预算').getCell('A1').value = 1
  const second = book.addWorksheet('说明'); second.getCell('A1').value = '第二张工作表'; second.getCell('A51').value = '下一页'
  const initial = await saveWorkbook(book), writes: Uint8Array[] = []
  const request = async (_path: string, init?: RequestInit): Promise<any> => {
    if (init?.method === 'PUT') { writes.push(init.body as Uint8Array); return { editorIdentity: 'a'.repeat(64), file: { ...file, filename: '预算.xlsx', revision: 2, sha256: 'b'.repeat(64) } } }
    return { editorIdentity: 'a'.repeat(64), file: { ...file, filename: '预算.xlsx' }, content: Buffer.from(initial).toString('base64') }
  }
  render(<LibraryContentEditor docId="file-a" request={request} onClose={() => {}} onSaved={() => {}} />)
  const cell = await screen.findByLabelText('预算!A1'); cell.focus()
  fireEvent.change(cell, { target: { value: '42' } })
  fireEvent.keyDown(cell, { key: 's', ctrlKey: true })
  await waitFor(() => expect(writes).toHaveLength(1))
  expect((await loadWorkbook(writes[0]!)).getWorksheet('预算')!.getCell('A1').value).toBe(42)
  await screen.findByText(/已保存 v2/)
  fireEvent.change(screen.getByLabelText('工作表'), { target: { value: String(second.id) } })
  expect((screen.getByLabelText('说明!A1') as HTMLInputElement).value).toBe('第二张工作表')
  fireEvent.click(screen.getByText('下一页行'))
  expect((screen.getByLabelText('说明!A51') as HTMLInputElement).value).toBe('下一页')
})
it('saves sanitized HTML from the real rich text editor and reopens it', async () => {
  let text = '<p>初始正文</p>', revision = 1
  const request = async (_path: string, init?: RequestInit): Promise<any> => {
    if (init?.method === 'PUT') { text = new TextDecoder().decode(init.body as Uint8Array); revision++; return { editorIdentity: 'a'.repeat(64), file: { ...file, filename: '正文.html', revision, sha256: 'b'.repeat(64) } } }
    return { editorIdentity: 'a'.repeat(64), file: { ...file, filename: '正文.html', revision }, content: body(text) }
  }
  const first = render(<LibraryContentEditor docId="file-a" request={request} onClose={() => {}} onSaved={() => {}} />)
  const rich = await screen.findByLabelText('HTML 富文本正文')
  rich.innerHTML = '<h2>编辑的标题</h2><p><strong>粗体</strong></p><script>alert(1)</script>'
  fireEvent.input(rich); fireEvent.click(screen.getByText('保存并更新检索'))
  await screen.findByText(/已保存 v2/)
  expect(text).toBe('<h2>编辑的标题</h2><p><strong>粗体</strong></p>')
  first.unmount(); render(<LibraryContentEditor docId="file-a" request={request} onClose={() => {}} onSaved={() => {}} />)
  expect((await screen.findByLabelText('HTML 富文本正文')).innerHTML).toBe(text)
})
it('opens readonly files without edit controls and publishes a historic draft against the current revision', async () => {
  let readOnly = true
  const writes: RequestInit[] = []
  const request = async (path: string, init?: RequestInit): Promise<any> => {
    if (init?.method === 'PUT') { writes.push(init); return { editorIdentity: 'a'.repeat(64), file: { ...file, revision: 4, sha256: 'b'.repeat(64) } } }
    if (path.endsWith('/versions')) return { editorIdentity: 'a'.repeat(64), versions: [{ revision: 1, authorUserId: 'u', createdAt: '2026-12-01' }] }
    return { editorIdentity: 'a'.repeat(64), file: { ...file, revision: 3, canEdit: !readOnly }, content: body(path.endsWith('/versions/1') ? 'historic' : 'current'), ...(path.endsWith('/versions/1') ? { version: { revision: 1 } } : {}) }
  }
  render(<LibraryContentEditor docId="file-a" request={request} onClose={() => {}} onSaved={() => {}} />)
  expect((await screen.findByLabelText('Markdown 正文') as HTMLTextAreaElement).disabled).toBe(true)
  readOnly = false; fireEvent.click(screen.getByText('读取最新版本'))
  await waitFor(() => expect((screen.getByLabelText('Markdown 正文') as HTMLTextAreaElement).disabled).toBe(false))
  fireEvent.click(screen.getByText('历史版本')); fireEvent.click(await screen.findByText('载入 v1 为草稿'))
  await waitFor(() => expect((screen.getByLabelText('Markdown 正文') as HTMLTextAreaElement).value).toBe('historic'))
  // The editor publishes its save handle in an effect after rendering the draft.
  const save = screen.getByRole<HTMLButtonElement>('button', { name: '保存并更新检索' })
  await waitFor(() => expect(save.disabled).toBe(false))
  fireEvent.click(save)
  await waitFor(() => expect(writes).toHaveLength(1))
  expect(writes[0]!.headers).toMatchObject({ 'X-Lumo-Expected-Revision': '3' })
  expect(new TextDecoder().decode(writes[0]!.body as Uint8Array)).toBe('historic')
})
it('replaces HTML draft with confirmed canonical bytes without leaving save busy', async () => {
  const request = async (_path: string, init?: RequestInit): Promise<any> => init?.method === 'PUT'
    ? { editorIdentity: 'a'.repeat(64), file: { ...file, filename: '正文.html', revision: 2, sha256: 'b'.repeat(64) }, content: body('<p>服务端规范内容</p>') }
    : { editorIdentity: 'a'.repeat(64), file: { ...file, filename: '正文.html' }, content: body('<p>初始</p>') }
  render(<LibraryContentEditor docId="file-a" request={request} onClose={() => {}} onSaved={() => {}} />)
  const rich = await screen.findByLabelText('HTML 富文本正文'); rich.innerHTML = '<p>草稿</p>'; fireEvent.input(rich)
  fireEvent.click(screen.getByText('保存并更新检索')); await screen.findByText(/已保存 v2/)
  expect(screen.getByLabelText('HTML 富文本正文').innerHTML).toBe('<p>服务端规范内容</p>')
  expect((screen.getByText('关闭编辑器') as HTMLButtonElement).disabled).toBe(false)
})
it('keeps an editable draft after quota rejection and allocates a fresh save identity', async () => {
  const writes: RequestInit[] = []
  const request = async (_path: string, init?: RequestInit): Promise<any> => {
    if (init?.method === 'PUT') { writes.push(init); if(writes.length===1)throw new ApiError(507,'额度不足','quota');return {editorIdentity:'a'.repeat(64),file:{...file,revision:2,sha256:'b'.repeat(64)}} }
    return {editorIdentity:'a'.repeat(64),file,content:body('original')}
  }
  render(<LibraryContentEditor docId="file-a" request={request} onClose={() => {}} onSaved={() => {}} />)
  fireEvent.change(await screen.findByLabelText('Markdown 正文'),{target:{value:'draft'}});fireEvent.click(screen.getByText('保存并更新检索'))
  await screen.findByText('额度不足');expect((screen.getByLabelText('Markdown 正文') as HTMLTextAreaElement).disabled).toBe(false)
  fireEvent.click(screen.getByText('保存并更新检索'));await waitFor(()=>expect(writes).toHaveLength(2))
  expect((writes[0]!.headers as Record<string,string>)['X-Lumo-Save-Id']).not.toBe((writes[1]!.headers as Record<string,string>)['X-Lumo-Save-Id'])
})
