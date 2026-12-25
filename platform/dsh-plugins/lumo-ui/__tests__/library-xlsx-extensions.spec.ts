import { expect, it } from 'vitest'
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate'
import { blankLibraryDocument } from '../src/client/library-document-creation.tsx'
import { validateEditableDocument } from '../src/library-content-format.ts'

async function change(part: string, edit: (xml: string) => string) {
  const archive = unzipSync(await blankLibraryDocument('xlsx'))
  archive[part] = strToU8(edit(strFromU8(archive[part]!)))
  return zipSync(archive)
}
it('accepts ordinary ExcelJS x14ac attributes and unchanged generated style defaults', async () => {
  const bytes = await blankLibraryDocument('xlsx'), archive = unzipSync(bytes)
  expect(strFromU8(archive['xl/worksheets/sheet1.xml']!)).toContain('x14ac:dyDescent')
  expect(strFromU8(archive['xl/styles.xml']!)).toContain('SlicerStyleLight1')
  expect(validateEditableDocument('ordinary.xlsx', bytes).format).toBe('xlsx')
})
it('rejects worksheet sparkline extLst before the editor can discard it', async () => {
  const bytes = await change('xl/worksheets/sheet1.xml', xml => xml.replace('</worksheet>', '<extLst><ext uri="{05C60535-1F16-4fd2-B633-F4F36F0B64E0}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"><x14:sparklineGroups xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"><x14:sparklineGroup displayEmptyCellsAs="gap"><x14:sparklines><x14:sparkline><xm:f>Sheet1!A1:A3</xm:f><xm:sqref>B1</xm:sqref></x14:sparkline></x14:sparklines></x14:sparklineGroup></x14:sparklineGroups></ext></extLst></worksheet>'))
  expect(() => validateEditableDocument('sparkline.xlsx', bytes)).toThrow(/扩展|原软件/)
})
it('rejects inline markup compatibility alternate content', async () => {
  const bytes = await change('xl/worksheets/sheet1.xml', xml => xml.replace('</worksheet>', '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice Requires="x14ac"><custom/></mc:Choice><mc:Fallback/></mc:AlternateContent></worksheet>'))
  expect(() => validateEditableDocument('alternate.xlsx', bytes)).toThrow(/扩展|原软件/)
})
it('rejects unknown workbook extensions', async () => {
  const bytes = await change('xl/workbook.xml', xml => xml.replace('</workbook>', '<extLst><ext uri="custom"><customData/></ext></extLst></workbook>'))
  expect(() => validateEditableDocument('extended.xlsx', bytes)).toThrow(/扩展|原软件/)
})
it('rejects custom style extensions that ExcelJS replaces with fixed defaults', async () => {
  const bytes = await change('xl/styles.xml', xml => xml.replace('defaultSlicerStyle="SlicerStyleLight1"', 'defaultSlicerStyle="ImportantCustomStyle"'))
  expect(() => validateEditableDocument('custom-style.xlsx', bytes)).toThrow(/扩展|原软件/)
})

it.each([[true, false], [false, false], [true, true], [false, true]])('rejects modern comment metadata before editing (threaded comments: %s, relocated parts: %s)', async (withComments, relocated) => {
  const archive = unzipSync(await blankLibraryDocument('xlsx'))
  const personId = '{11111111-1111-1111-1111-111111111111}'
  const personPart = relocated ? 'xl/people/list.xml' : 'xl/persons/person.xml'
  const commentPart = relocated ? 'xl/notes/thread1.xml' : 'xl/threadedComments/threadedComment1.xml'
  archive[personPart] = strToU8(`<personList xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments"><person displayName="Reviewer" id="${personId}" userId="reviewer@example.com" providerId="AD"/></personList>`)
  archive['xl/_rels/workbook.xml.rels'] = strToU8(strFromU8(archive['xl/_rels/workbook.xml.rels']!).replace('</Relationships>', `<Relationship Id="rIdPerson" Type="http://schemas.microsoft.com/office/2017/10/relationships/person" Target="${personPart.slice(3)}"/></Relationships>`))
  const contentTypes = [`<Override PartName="/${personPart}" ContentType="application/vnd.ms-excel.person+xml"/>`]
  if (withComments) {
    archive[commentPart] = strToU8(`<ThreadedComments xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments"><threadedComment ref="A1" dT="2026-12-04T01:00:00Z" personId="${personId}" id="{22222222-2222-2222-2222-222222222222}"><text>Important approval context</text></threadedComment></ThreadedComments>`)
    archive['xl/worksheets/_rels/sheet1.xml.rels'] = strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdComment" Type="http://schemas.microsoft.com/office/2017/10/relationships/threadedComment" Target="../${commentPart.slice(3)}"/></Relationships>`)
    contentTypes.push(`<Override PartName="/${commentPart}" ContentType="application/vnd.ms-excel.threadedcomments+xml"/>`)
  }
  archive['[Content_Types].xml'] = strToU8(strFromU8(archive['[Content_Types].xml']!).replace('</Types>', `${contentTypes.join('')}</Types>`))
  expect(() => validateEditableDocument('review-comments.xlsx', zipSync(archive))).toThrow(/线程批注|原软件/)
})
