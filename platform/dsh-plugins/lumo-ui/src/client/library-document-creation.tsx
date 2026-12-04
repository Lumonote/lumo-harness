import { useRef, useState } from 'react'
import { blankDocumentBytes } from '@docx-editor.dev/core'
import ExcelJS from 'exceljs'
import { api } from './api.ts'
import { saveWorkbook } from './library-workbook.ts'
import type { KnowledgeLibraryFile } from './surface-types.ts'

export async function blankLibraryDocument(format: 'docx' | 'xlsx' | 'md' | 'html'): Promise<Uint8Array<ArrayBuffer>> {
  if (format === 'docx') return new Uint8Array(blankDocumentBytes())
  if (format === 'xlsx') { const book = new ExcelJS.Workbook(); book.addWorksheet('工作表 1'); return saveWorkbook(book) }
  return new TextEncoder().encode(format === 'html' ? '<p><br></p>' : '# 新文档\n')
}
export function LibraryDocumentCreation({ folderId, disabled, onCreated }: { folderId: string | null; disabled: boolean; onCreated(file: KnowledgeLibraryFile): void | Promise<void> }) {
  const [format, setFormat] = useState<'docx' | 'xlsx' | 'md' | 'html'>('docx'), [name, setName] = useState('新文档'), [busy, setBusy] = useState(false), [error, setError] = useState(''), pending = useRef(false)
  const create = async () => {
    if (pending.current || disabled) return
    const title = name.trim()
    if (!title || /[\/\\\u0000-\u001f]/u.test(title)) { setError('填写有效的文档名称。'); return }
    pending.current = true; setBusy(true); setError('')
    try {
      const filename = `${title.replace(/\.(?:docx|xlsx|md|html)$/iu, '')}.${format}`
      const response = await api<{ file: KnowledgeLibraryFile }>(`/lumo/api/knowledge/library/files${folderId ? `?folder_id=${encodeURIComponent(folderId)}` : ''}`, { method: 'POST', body: await blankLibraryDocument(format), headers: { 'Content-Type': 'application/octet-stream', 'X-Lumo-File-Name': encodeURIComponent(filename) }, signal: AbortSignal.timeout(45_000) })
      if (!response?.file?.docId) throw new Error('新建回执无效，请刷新资料库确认结果。')
      await onCreated(response.file)
    } catch (reason) { setError(`${(reason as Error).message}；若请求中断，请先刷新资料库确认是否已经创建。`) }
    finally { pending.current = false; setBusy(false) }
  }
  return <div className="lumo-library-new-document"><div className="lumo-document-toolbar"><input aria-label="新文档名称" value={name} maxLength={100} disabled={disabled || busy} onChange={e => setName(e.target.value)} /><select aria-label="新文档格式" value={format} disabled={disabled || busy} onChange={e => setFormat(e.target.value as typeof format)}><option value="docx">Word · DOCX</option><option value="xlsx">Excel · XLSX</option><option value="md">Markdown</option><option value="html">HTML 富文本</option></select><button type="button" className="lumo-button lumo-secondary" disabled={disabled || busy} onClick={() => void create()}>{busy ? '正在新建…' : '新建并编辑'}</button></div>{error ? <p role="alert">{error}</p> : null}</div>
}
