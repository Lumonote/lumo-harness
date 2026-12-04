// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { LibraryContentEditor } from '../src/client/library-content-editor.tsx'
import { loadWorkbook, saveWorkbook } from '../src/client/library-workbook.ts'

afterEach(cleanup)

it.each(['A1', 'A2'])('recovers a rejected array formula edit at %s without losing other drafts', async address => {
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('Data')
  sheet.fillFormula('A1:A2', 'ROW(A1:A2)', [1, 2], 'array')
  sheet.getCell('C1').value = 'original'
  const bytes = await saveWorkbook(book), writes: Uint8Array[] = []
  const file = { docId: 'array', realm: 'r', filename: 'array.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', revision: 1, sha256: 'a'.repeat(64), canEdit: true }
  const request = async (path: string, init?: RequestInit): Promise<any> => {
    if (path.endsWith('/editor-identity')) return { editorIdentity: 'a'.repeat(64) }
    if (init?.method === 'PUT') {
      writes.push(init.body as Uint8Array)
      return { editorIdentity: 'a'.repeat(64), file: { ...file, revision: 2, sha256: 'b'.repeat(64) } }
    }
    return { editorIdentity: 'a'.repeat(64), file, content: Buffer.from(bytes).toString('base64') }
  }
  render(<LibraryContentEditor docId="array" request={request} onClose={() => {}} onSaved={() => {}} />)
  const valid = await screen.findByLabelText('Data!C1')
  fireEvent.change(valid, { target: { value: 'valuable new text' } }); fireEvent.blur(valid)
  const array = screen.getByLabelText(`Data!${address}`) as HTMLInputElement, original = array.value
  fireEvent.change(array, { target: { value: 'invalid edit' } }); fireEvent.blur(array)
  await screen.findByText('数组公式区域请下载后在 Excel 中编辑')
  expect(writes).toHaveLength(0)
  fireEvent.change(array, { target: { value: original } }); fireEvent.blur(array)
  fireEvent.click(screen.getByRole('button', { name: '保存并更新检索' }))
  await waitFor(() => expect(writes).toHaveLength(1))
  const reopened = (await loadWorkbook(writes[0]!)).getWorksheet('Data')!
  expect(reopened.getCell('C1').value).toBe('valuable new text')
  expect(reopened.getCell('A1').value).toMatchObject({ formula: 'ROW(A1:A2)', shareType: 'array', ref: 'A1:A2' })
  expect(reopened.getCell('A2').value).toBe(2)
})
