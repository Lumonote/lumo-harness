// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { createDocxEditor } from '@docx-editor.dev/core'
import { unzipSync } from 'fflate'
import { editableDocumentText, validateEditableDocument } from '../src/library-content-format.ts'

it('edits and serializes a real Word file, then reopens its text and formatting', async () => {
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  const container = document.createElement('div'); document.body.append(container)
  const editor = createDocxEditor({ container, document: 'blank' })
  editor.exec({ type: 'selectAll' })
  try {
    expect(editor.exec({ type: 'insertText', text: '在线 Word 正文' }).ok).toBe(true)
    expect(editor.exec({ type: 'toggleMark', mark: 'bold' }).ok).toBe(true)
    expect(editor.exec({ type: 'insertText', text: '加粗内容' }).ok).toBe(true)
    const bytes = new Uint8Array(await editor.save())
    validateEditableDocument('report.docx', bytes)
    expect(await editableDocumentText('docx', bytes)).toContain('在线 Word 正文加粗内容')
    expect(new TextDecoder().decode(unzipSync(bytes)['word/document.xml'])).toMatch(/<w:b(?:\s|\/|>)/u)
    const reopened = createDocxEditor({ container: document.createElement('div'), document: bytes })
    try { expect(reopened.getParagraphs().map(p => p.text).join('\n')).toContain('在线 Word 正文加粗内容') }
    finally { reopened.destroy() }
  } finally { editor.destroy(); container.remove(); canvas.mockRestore() }
})
