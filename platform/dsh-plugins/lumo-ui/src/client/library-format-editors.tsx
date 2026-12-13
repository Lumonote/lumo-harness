import { useEffect, useMemo, useRef, useState } from 'react'
import type { ComponentType, RefAttributes } from 'react'
import { DocxEditor, type DocxEditorProps, type DocxEditorRef } from '@docx-editor.dev/react'
import zhCN from '@docx-editor.dev/i18n/zh-CN'
// The React adapter stylesheet only forwards a package @import. Use the complete
// public core stylesheet so the shell's inline-CSS bundle includes every rule.
import '@docx-editor.dev/core/styles/editor.css'
import type ExcelJS from 'exceljs'
import { marked } from 'marked'
import { cellInput, loadWorkbook, saveWorkbook, setCellInput } from './library-workbook.ts'
import { cleanDocumentHtml, type EditableFormat } from './library-document-formats.ts'

export interface DocumentEditorHandle { bytes(): Promise<Uint8Array<ArrayBuffer>> }
interface Props { bytes: Uint8Array<ArrayBuffer>; format: EditableFormat; filename: string; disabled: boolean; onChange(): void; onReady(handle: DocumentEditorHandle): void; onSave(): void; onError(message: string): void }
const TypedDocxEditor = DocxEditor as unknown as ComponentType<DocxEditorProps & RefAttributes<DocxEditorRef>>
export function LibraryFormatEditor(props: Props) {
  return props.format === 'docx' ? <WordEditor {...props} /> : props.format === 'xlsx' ? <SheetEditor {...props} /> : <TextEditor {...props} />
}
function WordEditor({ bytes, filename, disabled, onChange, onReady, onSave, onError }: Props) {
  const ref = useRef<DocxEditorRef>(null), ready = useRef(false)
  return <div className="lumo-word-editor"><p>支持 Word 正文和格式编辑；分页为估算，最终版式请在 Word 中核对。</p><TypedDocxEditor ref={ref} document={bytes} title={filename} mode={disabled ? 'view' : 'edit'} i18n={zhCN} locale="zh-CN" colorMode="light" menu={false}
    onReady={() => { ready.current = true; onReady({ async bytes() { const result = await ref.current?.save(); if (!result) throw new Error('Word 编辑器尚未就绪'); return new Uint8Array(result) } }) }}
    onChange={() => { if (ready.current) onChange() }} onSave={onSave} onOpen={() => onError('请先关闭编辑器，再从资料库选择其他文件。')} /></div>
}
function SheetEditor({ bytes, disabled, onChange, onReady, onError }: Props) {
  const [book, setBook] = useState<ExcelJS.Workbook | null>(null), [sheetId, setSheetId] = useState(0), [page, setPage] = useState(0), [columnPage, setColumnPage] = useState(0), [tick, setTick] = useState(0)
  const drafts = useRef(new Map<string, { sheet: ExcelJS.Worksheet; address: string; text: string }>())
  const flush = (value: ExcelJS.Workbook) => { for (const [key, draft] of drafts.current) { setCellInput(value, draft.sheet, draft.address, draft.text); drafts.current.delete(key) } }
  useEffect(() => { let alive = true; loadWorkbook(bytes).then(value => { if (!alive) return; setBook(value); setSheetId(value.worksheets[0]?.id ?? 0); onReady({ bytes: () => { flush(value); return saveWorkbook(value) } }) }).catch(error => { if (alive) onError(String(error.message ?? error)) }); return () => { alive = false } }, [bytes])
  if (!book) return <p>正在读取 Excel 工作簿…</p>
  const sheet = book.getWorksheet(sheetId)
  if (!sheet) return <p>此文件没有工作表。</p>
  const rowCount = Math.min(10_000, Math.max(sheet.rowCount + 10, 30)), colCount = Math.min(256, Math.max(sheet.columnCount + 2, 10))
  const rows = Array.from({ length: Math.min(50, rowCount - page * 50) }, (_, i) => i + page * 50 + 1)
  const cols = Array.from({ length: Math.min(16, colCount - columnPage * 16) }, (_, i) => i + columnPage * 16 + 1)
  return <div className="lumo-sheet-editor"><p>按 Enter、离开单元格或保存会确认输入。公式以 = 开头，单引号前缀保留文本；公式将在 Excel 打开后重算。</p>
    <div className="lumo-document-toolbar"><label>工作表 <select aria-label="工作表" value={sheetId} onChange={event => { setSheetId(Number(event.target.value)); setPage(0); setColumnPage(0) }}>{book.worksheets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label><button disabled={page === 0} onClick={() => setPage(page - 1)}>上一页行</button><span>{page * 50 + 1}–{page * 50 + rows.length} 行</span><button disabled={(page + 1) * 50 >= rowCount} onClick={() => setPage(page + 1)}>下一页行</button><button disabled={columnPage === 0} onClick={() => setColumnPage(columnPage - 1)}>前 16 列</button><button disabled={(columnPage + 1) * 16 >= colCount} onClick={() => setColumnPage(columnPage + 1)}>后 16 列</button></div>
    <div className="lumo-sheet-scroll"><table><thead><tr><th>行</th>{cols.map(col => <th key={col}>{sheet.getColumn(col).letter}</th>)}</tr></thead><tbody>{rows.map(row => <tr key={row}><th>{row}</th>{cols.map(col => {
      const cell = sheet.getCell(row, col), merged = cell.isMerged && cell.master.address !== cell.address
      return <td key={`${sheet.id}:${cell.address}:${tick}`}><input aria-label={`${sheet.name}!${cell.address}`} defaultValue={cellInput(cell)} disabled={disabled || merged} title={merged ? `合并至 ${cell.master.address}` : cell.address}
        style={{ fontWeight: cell.font?.bold ? 'bold' : undefined, fontStyle: cell.font?.italic ? 'italic' : undefined }}
        onChange={event => { drafts.current.set(`${sheet.id}:${cell.address}`, { sheet, address: cell.address, text: event.target.value }); onChange() }}
        onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }} onBlur={() => { if (disabled || !drafts.current.size) return; try { flush(book); setTick(value => value + 1) } catch (error) { onError(String((error as Error).message)) } }} /></td>
    })}</tr>)}</tbody></table></div></div>
}
function TextEditor({ bytes, format, disabled, onChange, onReady }: Props) {
  const initial = useMemo(() => new TextDecoder().decode(bytes), [bytes]), [text, setText] = useState(format === 'html' ? cleanDocumentHtml(initial) : initial), [source, setSource] = useState(false), rich = useRef<HTMLDivElement>(null), current = useRef(text)
  const change = (value: string) => { current.current = value; setText(value); onChange() }
  useEffect(() => { onReady({ async bytes() { return new TextEncoder().encode(format === 'html' ? cleanDocumentHtml(current.current) : current.current) } }) }, [])
  useEffect(() => { if (!source && rich.current) rich.current.innerHTML = cleanDocumentHtml(current.current) }, [source])
  const command = (name: string, value?: string) => { if (disabled) return; rich.current?.focus(); document.execCommand(name, false, value); if (rich.current) change(rich.current.innerHTML) }
  return format === 'markdown' ? <div className="lumo-markdown-editor"><textarea aria-label="Markdown 正文" value={text} disabled={disabled} onChange={e => change(e.target.value)} spellCheck={false} /><article aria-label="Markdown 预览" dangerouslySetInnerHTML={{ __html: cleanDocumentHtml(marked.parse(text, { async: false }) as string) }} /></div> : <div className="lumo-html-editor">
    <p>保存保留安全的文字、标题、列表、链接与表格；脚本、嵌入媒体、图片和自定义样式会移除。</p><div className="lumo-document-toolbar"><button onClick={() => setSource(!source)}>{source ? '富文本编辑' : 'HTML 源码'}</button>{!source ? <>
      {([['bold', '粗体'], ['italic', '斜体'], ['underline', '下划线'], ['insertUnorderedList', '无序列表'], ['insertOrderedList', '有序列表']] as const).map(([name, label]) => <button key={name} disabled={disabled} onMouseDown={e => e.preventDefault()} onClick={() => command(name)}>{label}</button>)}
      <button disabled={disabled} onMouseDown={e => e.preventDefault()} onClick={() => command('formatBlock', 'h2')}>标题</button><button disabled={disabled} onMouseDown={e => e.preventDefault()} onClick={() => command('formatBlock', 'p')}>正文</button><button disabled={disabled} onMouseDown={e => e.preventDefault()} onClick={() => command('insertHTML', '<table><tbody><tr><td>列一</td><td>列二</td></tr><tr><td>内容</td><td>内容</td></tr></tbody></table><p><br></p>')}>插入表格</button>
    </> : null}</div>
    {source ? <textarea aria-label="HTML 源码" value={text} disabled={disabled} onChange={e => change(e.target.value)} spellCheck={false} /> : <div ref={rich} role="textbox" aria-label="HTML 富文本正文" aria-multiline="true" contentEditable={!disabled} suppressContentEditableWarning onInput={event => change(event.currentTarget.innerHTML)} onPaste={event => { event.preventDefault(); command('insertHTML', cleanDocumentHtml(event.clipboardData.getData('text/html') || event.clipboardData.getData('text/plain').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('\n', '<br>'))) }} />}
  </div>
}
