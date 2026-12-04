import ExcelJS from 'exceljs'

export async function loadWorkbook(bytes: Uint8Array): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(bytes as never)
  if (workbook.worksheets.length > 50 || workbook.worksheets.some(sheet => sheet.rowCount > 10_000 || sheet.columnCount > 256)) throw new Error('在线表格支持最多 50 张工作表、每表 10,000 行和 256 列；请下载此文件编辑。')
  return workbook
}
export async function saveWorkbook(workbook: ExcelJS.Workbook): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await workbook.xlsx.writeBuffer())
}
export function cellInput(cell: ExcelJS.Cell): string {
  if (cell.formula) return `=${cell.formula}`
  if (cell.value instanceof Date) return cell.value.toISOString()
  return cell.text
}
export function setCellInput(workbook: ExcelJS.Workbook, sheet: ExcelJS.Worksheet, address: string, input: string): void {
  const cell = sheet.getCell(address)
  if (cell.isMerged && cell.master.address !== address) throw new Error('请编辑合并区域的左上角单元格')
  // Restoring a rejected draft to its displayed value is a no-op, including
  // protected array cells. Let the editor clear that draft without changing it.
  if (input === cellInput(cell)) return
  sheet.eachRow(row => row.eachCell(item => {
    const value = item.value
    if (!value || typeof value !== 'object' || !('shareType' in value) || value.shareType !== 'array' || !('ref' in value) || typeof value.ref !== 'string') return
    const [first, last = first] = value.ref.split(':'), start = sheet.getCell(first!), end = sheet.getCell(last!)
    if (Number(cell.row) >= Number(start.row) && Number(cell.row) <= Number(end.row) && Number(cell.col) >= Number(start.col) && Number(cell.col) <= Number(end.col)) throw new Error('数组公式区域请下载后在 Excel 中编辑')
  }))
  // Resolve clones before changing their master; afterward ExcelJS can no longer
  // derive their translated expressions and serialization would become impossible.
  const clones: Array<{ cell: ExcelJS.Cell; formula: string }> = []
  sheet.eachRow(row => row.eachCell(item => {
    const value = item.value
    if (value && typeof value === 'object' && 'sharedFormula' in value && value.sharedFormula === cell.address) clones.push({ cell: item, formula: item.formula })
  }))
  for (const clone of clones) clone.cell.value = { formula: clone.formula }
  cell.value = input.startsWith("'") ? input.slice(1) : input.startsWith('=') && input.length > 1 ? { formula: input.slice(1) }
    : input === '' ? null : /^(?:true|false)$/iu.test(input) ? input.toLowerCase() === 'true'
    : /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/iu.test(input) && Number.isFinite(Number(input)) ? Number(input) : input
  // This editor does not evaluate formulas. Never retain cached results after an edit.
  workbook.eachSheet(item => item.eachRow(row => row.eachCell(c => {
    const value = c.value
    if (value && typeof value === 'object' && ('formula' in value || 'sharedFormula' in value)) { const { result: _cached, ...formula } = value; c.value = formula }
  })))
  workbook.calcProperties.fullCalcOnLoad = true
}
