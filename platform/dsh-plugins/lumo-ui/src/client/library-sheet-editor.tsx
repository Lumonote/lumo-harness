import { useEffect, useRef, useState } from 'react'
import ExcelJS from 'exceljs'
import { cellInput, loadWorkbook, saveWorkbook, setCellInput } from './library-workbook.ts'
import type { DocumentEditorProps as Props } from './library-format-editors.tsx'

export function blankSheet() {
  const book = new ExcelJS.Workbook()
  book.addWorksheet('工作表 1')
  return saveWorkbook(book)
}
export function SheetEditor({ bytes, disabled, onChange, onReady, onError }: Props) {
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
