import { expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { loadWorkbook, saveWorkbook, setCellInput } from '../src/client/library-workbook.ts'

it('edits actual XLSX bytes and preserves sheets, styles, merges, formulas and names on reopen', async () => {
  const original = new ExcelJS.Workbook(), sheet = original.addWorksheet('预算')
  sheet.getCell('A1').value = 10; sheet.getCell('A1').numFmt = '0.00'
  sheet.getCell('A1').font = { bold: true, color: { argb: 'FFFF0000' } }
  sheet.getCell('B1').value = { formula: 'A1*2', result: 20 }
  sheet.mergeCells('A3:B3'); sheet.getCell('A3').value = '合并标题'
  original.addWorksheet('说明').getCell('A1').value = '保留'
  original.definedNames.add('预算!$A$1', 'Budget')
  const edited = await loadWorkbook(new Uint8Array(await original.xlsx.writeBuffer()))
  setCellInput(edited, edited.worksheets[0]!, 'A1', '25')
  const reopened = new ExcelJS.Workbook(); await reopened.xlsx.load(await saveWorkbook(edited) as never)
  expect(reopened.worksheets.map(s => s.name)).toEqual(['预算', '说明'])
  expect(reopened.worksheets[0]!.getCell('A1').value).toBe(25)
  expect(reopened.worksheets[0]!.getCell('A1').font.bold).toBe(true)
  expect(reopened.worksheets[0]!.getCell('A1').numFmt).toBe('0.00')
  expect(reopened.worksheets[0]!.getCell('B1').formula).toBe('A1*2')
  expect(reopened.worksheets[0]!.getCell('B1').result).toBeUndefined()
  expect(reopened.worksheets[0]!.getCell('B3').master.address).toBe('A3')
  expect(reopened.definedNames.getRanges('Budget').ranges).toEqual(["'预算'!$A$1"])
})
it('protects merged slave cells and retains explicitly quoted numeric strings', async () => {
  const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('数据')
  sheet.mergeCells('A1:B1')
  expect(() => setCellInput(book, sheet, 'B1', 'lost')).toThrow(/合并/)
  setCellInput(book, sheet, 'C1', "'0012")
  setCellInput(book, sheet, 'D1', '=C1+2')
  expect(sheet.getCell('C1').value).toBe('0012')
  expect(sheet.getCell('D1').formula).toBe('C1+2')
})
it('preserves shared and array formula structure while clearing stale cached results',async()=>{
  const book=new ExcelJS.Workbook(),sheet=book.addWorksheet('数据')
  sheet.fillFormula('A1:A2','B1*2',[2,4],'shared');sheet.fillFormula('C1:C2','B1:B2*3',[3,6],'array')
  sheet.getCell('B1').value=1;sheet.getCell('B2').value=2
  const reopened=await loadWorkbook(await saveWorkbook(book)),data=reopened.worksheets[0]!
  setCellInput(reopened,data,'B1','8')
  expect(()=>setCellInput(reopened,data,'C2','lost')).toThrow(/数组公式/)
  const saved=await loadWorkbook(await saveWorkbook(reopened)),cells=saved.worksheets[0]!
  expect(cells.getCell('A1').value).toMatchObject({formula:'B1*2',shareType:'shared',ref:'A1:A2'})
  expect(cells.getCell('A2').value).toMatchObject({sharedFormula:'A1'})
  expect(cells.getCell('C1').value).toMatchObject({formula:'B1:B2*3',shareType:'array',ref:'C1:C2'})
  expect(cells.getCell('A1').result).toBeUndefined()
})
it.each(['B1', 'B2'])('edits shared formula %s without stranding dependent cells or breaking save', async address => {
  const original = new ExcelJS.Workbook(), sheet = original.addWorksheet('Data')
  sheet.getCell('A1').value = 2; sheet.getCell('A2').value = 3; sheet.getCell('A3').value = 4
  sheet.fillFormula('B1:B3', 'A1*2', [4, 6, 8], 'shared'); sheet.getCell('B3').font = { bold: true }
  const book = await loadWorkbook(await saveWorkbook(original)), data = book.getWorksheet('Data')!
  setCellInput(book, data, address, '10')
  const reopened = (await loadWorkbook(await saveWorkbook(book))).getWorksheet('Data')!
  expect(reopened.getCell(address).value).toBe(10)
  expect(reopened.getCell(address === 'B1' ? 'B2' : 'B1').formula).toBe(address === 'B1' ? 'A2*2' : 'A1*2')
  expect(reopened.getCell('B3').formula).toBe('A3*2')
  expect(reopened.getCell('B3').font.bold).toBe(true)
  expect(reopened.getCell('B3').result).toBeUndefined()
})
