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
  const [book, setBook] = useState<ExcelJS.Workbook | null>(null), [sheetId, setSheetId] = useState(0)
  const [page, setPage] = useState(0), [columnPage, setColumnPage] = useState(0), [, setTick] = useState(0)
  const [failure, setFailure] = useState(''), [attempt, setAttempt] = useState(0)
  const drafts = useRef(new Map<string, { sheet: ExcelJS.Worksheet; address: string; text: string }>())
  const flush = (value: ExcelJS.Workbook) => { for (const [key, draft] of drafts.current) { setCellInput(value, draft.sheet, draft.address, draft.text); drafts.current.delete(key) } }
  useEffect(() => {
    let alive = true
    loadWorkbook(bytes).then(value => {
      if (!alive) return
      if (!value.worksheets.length) throw Error('此文件没有工作表。')
      setBook(value)
      setSheetId(value.worksheets[0]!.id)
    }).catch(error => { if (alive) setFailure(String(error.message ?? error)) })
    return () => { alive = false }
  }, [bytes, attempt])
  useEffect(() => {
    if (!book) return
    // Report usability after the first grid commit. A background snapshot must
    // not commit a partially entered formula into the live worksheet.
    onReady({
      bytes() { flush(book); return saveWorkbook(book) },
      async backupBytes() {
        if (!drafts.current.size) return saveWorkbook(book)
        const pending = [...drafts.current.values()]
        const copy = await loadWorkbook(await saveWorkbook(book))
        for (const { sheet, address, text } of pending) setCellInput(copy, copy.getWorksheet(sheet.name)!, address, text)
        return saveWorkbook(copy)
      },
    })
  }, [book])
  if (failure) return <div role="alert">Excel 工作簿打开失败。{failure}
    <button onClick={() => { setFailure(''); setAttempt(value => value + 1) }}>重试打开 Excel</button>
  </div>
  if (!book) return <p role="status"><progress aria-label="读取工作簿" /> 正在读取 Excel 工作簿…</p>
  const sheet = book.getWorksheet(sheetId)
  if (!sheet) return <p>此文件没有工作表。</p>
  const rowCount = Math.min(10_000, Math.max(sheet.rowCount + 10, 30)), colCount = Math.min(256, Math.max(sheet.columnCount + 2, 10))
  const rows = Array.from({ length: Math.min(50, rowCount - page * 50) }, (_, i) => i + page * 50 + 1)
  const cols = Array.from({ length: Math.min(16, colCount - columnPage * 16) }, (_, i) => i + columnPage * 16 + 1)
  return <div className="lumo-sheet-editor"><p>按 Enter、离开单元格或保存会确认输入。公式以 = 开头，单引号前缀保留文本；公式将在 Excel 打开后重算。</p>
    <div className="lumo-document-toolbar"><label>工作表 <select aria-label="工作表" value={sheetId} onChange={event => { setSheetId(Number(event.target.value)); setPage(0); setColumnPage(0) }}>{book.worksheets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label><button disabled={page === 0} onClick={() => setPage(page - 1)}>上一页行</button><span>{page * 50 + 1}–{page * 50 + rows.length} 行</span><button disabled={(page + 1) * 50 >= rowCount} onClick={() => setPage(page + 1)}>下一页行</button><button disabled={columnPage === 0} onClick={() => setColumnPage(columnPage - 1)}>前 16 列</button><button disabled={(columnPage + 1) * 16 >= colCount} onClick={() => setColumnPage(columnPage + 1)}>后 16 列</button></div>
    <div className="lumo-sheet-scroll"><table><thead><tr><th>行</th>{cols.map(col => <th key={col}>{sheet.getColumn(col).letter}</th>)}</tr></thead><tbody>{rows.map(row => <tr key={row}><th>{row}</th>{cols.map(col => {
      // getCell creates blank cells, growing both dimensions on every render.
      const cell = sheet.findCell(row, col)
      const master = cell?.isMerged && cell.master.address !== cell.address ? cell.master.address : undefined
      const address = sheet.getColumn(col).letter + row, value = cell ? cellInput(cell) : ''
      const key = `${sheet.id}:${address}`
      return <td key={`${key}:${value}`}><input aria-label={`${sheet.name}!${address}`} defaultValue={drafts.current.get(key)?.text ?? value} disabled={disabled || Boolean(master)} title={master ? `合并至 ${master}` : address}
        style={{ fontWeight: cell?.font?.bold ? 'bold' : undefined, fontStyle: cell?.font?.italic ? 'italic' : undefined }}
        onChange={event => { drafts.current.set(key, { sheet, address, text: event.target.value }); onChange() }}
        onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur() }} onBlur={() => { if (disabled || !drafts.current.size) return; try { flush(book); setTick(value => value + 1) } catch (error) { onError(String((error as Error).message)) } }} /></td>
    })}</tr>)}</tbody></table></div></div>
}
