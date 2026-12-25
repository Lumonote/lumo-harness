import { expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { validateEditableDocument, sanitizeDocumentHtml, editableDocumentText } from '../src/library-content-format.ts'
import { blankLibraryDocument } from '../src/client/library-document-creation.tsx'

const office = (xml: string, extra: Record<string, Uint8Array> = {}) => zipSync({ '[Content_Types].xml': strToU8('<Types/>'), 'word/document.xml': strToU8(xml), ...extra })
it('rejects malformed Office XML before a document can replace its indexed source', () => {
  expect(() => validateEditableDocument('a.docx', office('<document><body>broken</document>'))).toThrow()
})
it('accepts a real empty document and blocks encoded external relationship schemes', () => {
  expect(validateEditableDocument('a.docx', office('<document><body/></document>')).format).toBe('docx')
  expect(() => validateEditableDocument('a.docx', office('<document/>', { 'word/_rels/document.xml.rels': strToU8('<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" TargetMode="External" Target="java&#x73;cript:alert(1)"/></Relationships>') }))).toThrow()
})
it('HTML sanitation removes executable content and keeps readable rich text', () => {
  expect(sanitizeDocumentHtml('<p onclick="bad()">正文 <b>强调</b></p><script>secret()</script><a href="javascript:bad()">链接</a><table><tr><td colspan="2">表格</td></tr></table>')).toBe('<p>正文 <b>强调</b></p><a rel="noreferrer noopener">链接</a><table><tbody><tr><td colspan="2">表格</td></tr></tbody></table>')
})
it.each(['docx', 'xlsx', 'md', 'html'] as const)('creates uploadable real %s bytes with a valid editable structure', async format => {
  const bytes = await blankLibraryDocument(format)
  expect(bytes.byteLength).toBeGreaterThan(0)
  const validated = validateEditableDocument(`新文档.${format}`, bytes)
  expect(typeof await editableDocumentText(validated.format, validated.bytes)).toBe('string')
})
it('classifies a damaged Office zip as a client input error', () => {
  expect(() => validateEditableDocument('损坏.xlsx', new TextEncoder().encode('broken'))).toThrow(TypeError)
})
