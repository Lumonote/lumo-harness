// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { createDocxEditor } from '@docx-editor.dev/core'
import ExcelJS from 'exceljs'
import { loadWorkbook, saveWorkbook, setCellInput } from '../src/client/library-workbook.ts'
import { decodeDocumentContent } from '../src/client/library-document-formats.ts'
import { editableDocumentText, validateEditableDocument } from '../src/library-content-format.ts'

it('reopens a max-row XLSX after edits without losing sheet boundaries', async () => {
  const source = new ExcelJS.Workbook()
  const sheet = source.addWorksheet('预算')
  for (let row = 1; row <= 10_000; row++) sheet.addRow([row, '科目 ' + row])
  const bytes = await saveWorkbook(source)
  const editing = await loadWorkbook(decodeDocumentContent(Buffer.from(bytes).toString('base64')))
  setCellInput(editing, editing.worksheets[0]!, 'B10000', '更新末行')
  const saved = await saveWorkbook(editing)
  validateEditableDocument('预算.xlsx', saved)
  const result = (await loadWorkbook(saved)).worksheets[0]!
  expect(result.rowCount).toBe(10_000)
  expect(result.getCell('B1').value).toBe('科目 1')
  expect(result.getCell('B10000').value).toBe('更新末行')
}, 60_000)

it('opens, saves and tears down a long Word document repeatedly', async () => {
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  const source = '大文档长段落与样式检查。'.repeat(3000)
  let bytes: Uint8Array<ArrayBuffer> | undefined
  const host = document.createElement('div')
  document.body.append(host)
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const editor = createDocxEditor({ container: host, document: bytes ?? 'blank' })
      try {
        if (!attempt) {
          editor.exec({ type: 'selectAll' })
          expect(editor.exec({ type: 'insertText', text: source }).ok).toBe(true)
        }
        expect(editor.getParagraphs().map(p => p.text).join('')).toBe(source)
        bytes = new Uint8Array(await editor.save())
      } finally { editor.destroy() }
      expect(host.querySelectorAll('[contenteditable=true]')).toHaveLength(0)
    }
    validateEditableDocument('大文档.docx', bytes!)
    expect(await editableDocumentText('docx', bytes!)).toContain(source)
  } finally {
    canvas.mockRestore()
    host.remove()
  }
}, 60_000)
