import { unzipSync, strFromU8 } from 'fflate'
import { parseFragment, serialize, type DefaultTreeAdapterMap } from 'parse5'
import { SaxesParser } from 'saxes'
import ExcelJS from 'exceljs'

export const EDITOR_LIMIT = 8 * 1024 * 1024
export type DocumentFormat = 'docx' | 'xlsx' | 'markdown' | 'html'
export function documentFormat(name: string): DocumentFormat | undefined {
  const ext = name.split('.').pop()?.toLowerCase()
  return ext === 'docx' || ext === 'xlsx' ? ext : ext === 'md' || ext === 'markdown' ? 'markdown' : ext === 'html' || ext === 'htm' ? 'html' : undefined
}
const tags = new Set('p br div span strong b em i u s h1 h2 h3 h4 h5 h6 ul ol li blockquote pre code table thead tbody tfoot tr th td a hr'.split(' '))
const forbidden = new Set('script style iframe object embed svg math template link meta base form input button textarea select'.split(' '))
/** A parsed allowlist, shared by publication and editor previews; no raw HTML regex sanitation. */
export function sanitizeDocumentHtml(html: string): string {
  const root = parseFragment(html)
  const walk = (parent: DefaultTreeAdapterMap['parentNode']) => {
    parent.childNodes = parent.childNodes.flatMap(node => {
      if (node.nodeName === '#comment') return []
      if (!('tagName' in node)) return [node]
      if (forbidden.has(node.tagName)) return []
      walk(node)
      if (!tags.has(node.tagName)) return node.childNodes
      node.attrs = node.attrs.filter(attr => {
        if (['title', 'colspan', 'rowspan'].includes(attr.name)) return attr.name === 'title' || /^\d{1,2}$/u.test(attr.value)
        if (node.tagName === 'a' && attr.name === 'href') return /^(?:https?:\/\/|mailto:|#)/iu.test(attr.value)
        return false
      })
      if (node.tagName === 'a') node.attrs.push({ name: 'rel', value: 'noreferrer noopener' })
      return [node]
    })
  }
  walk(root)
  return serialize(root)
}
export function htmlDocumentText(html: string): string {
  const root = parseFragment(html)
  const visit = (node: DefaultTreeAdapterMap['node']): string => 'value' in node ? node.value : 'childNodes' in node ? node.childNodes.map(visit).join(' ') : ''
  return visit(root).replace(/\s+/gu, ' ').trim()
}
export function validateEditableDocument(filename: string, bytes: Uint8Array): { format: DocumentFormat; bytes: Uint8Array } {
  const format = documentFormat(filename)
  if (!format) throw new TypeError('当前在线编辑支持 DOCX、XLSX、Markdown 和 HTML；旧版 DOC/XLS 请先转换格式')
  if (bytes.byteLength > EDITOR_LIMIT) throw new RangeError('在线编辑文件上限为 8 MiB')
  if (format === 'markdown' || format === 'html') {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return { format, bytes: format === 'html' ? new TextEncoder().encode(sanitizeDocumentHtml(text)) : bytes }
  }
  let total = 0, count = 0
  let archive: Record<string, Uint8Array>
  try { archive = unzipSync(bytes, { filter: entry => {
    total += entry.originalSize; count++
    if (total > 32 * 1024 * 1024 || count > 1000 || /(?:^|\/)\.\.(?:\/|$)|^\//u.test(entry.name)) throw new RangeError('Office 文件解压内容过大或路径无效')
    return true
  } }) } catch (error) { if (error instanceof RangeError) throw error; throw new TypeError('Office 压缩文件损坏或结构无效') }
  const names = Object.keys(archive)
  const rejectComments = () => { throw new TypeError('此 Excel 含无法保留的线程批注或批注作者数据；请下载后使用原软件编辑') }
  if (!archive['[Content_Types].xml'] || !archive[format === 'docx' ? 'word/document.xml' : 'xl/workbook.xml']) throw new TypeError('Office 文件结构无效')
  if (names.some(name => /vbaProject|(?:^|\/)(?:embeddings|activeX)\//iu.test(name))) throw new TypeError('含宏、嵌入对象或 ActiveX 的文件不能在线编辑')
  if (format === 'xlsx' && names.some(name => /^xl\/(?:threadedComments|persons)\//iu.test(name))) rejectComments()
  if (format === 'xlsx' && names.some(name => /^xl\/(?:drawings|charts|pivot|externalLinks|slicer|queryTables|richData)|^xl\/(?:connections|metadata)\.xml/iu.test(name))) throw new TypeError('此 Excel 含图表、图片、透视表、外部数据或扩展数据；请下载后使用原软件编辑')
  if (Object.values(archive).reduce((sum, value) => sum + value.length, 0) > 32 * 1024 * 1024) throw new RangeError('Office 文件解压内容过大')
  for (const [name, value] of Object.entries(archive)) {
    if (name.endsWith('.xml') || name.endsWith('.rels')) {
      const xml = strFromU8(value)
      if (/<!DOCTYPE|<!ENTITY/iu.test(xml)) throw new TypeError('Office 文件包含不支持的 XML 定义')
      const parser = new SaxesParser({ xmlns: true })
      parser.on('error', () => { throw new TypeError('Office 文件 XML 结构无效') })
      // ExcelJS preserves ordinary x14ac attributes, but silently drops unknown
      // inline extensions. Its styles writer always emits two harmless default
      // style declarations; allow exactly those generated leaves, not custom data.
      const stack: Array<{ local: string; uri: string; extensionId?: string }> = []
      const rejectExtension = () => { throw new TypeError('此 Excel 含无法保留的内联扩展、迷你图或兼容内容；请下载后使用原软件编辑') }
      parser.on('opentag', tag => {
        const attributes = Object.fromEntries(Object.values(tag.attributes).map(attr => [attr.local, attr.value]))
        // OOXML part paths are arbitrary: identify comments by package metadata
        // and XML namespace as well as their usual directory names.
        if (format === 'xlsx' && (
          tag.uri === 'http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments'
          || name === '[Content_Types].xml' && ['application/vnd.ms-excel.threadedcomments+xml', 'application/vnd.ms-excel.person+xml'].includes(attributes.ContentType?.toLowerCase() ?? '')
          || name.endsWith('.rels') && tag.local === 'Relationship' && /\/(?:threadedComment|person)$/u.test(attributes.Type ?? '')
        )) rejectComments()
        if (format === 'xlsx' && name.startsWith('xl/') && name.endsWith('.xml')) {
          const parent = stack.at(-1), attrs = Object.values(tag.attributes).filter(attr => attr.uri !== 'http://www.w3.org/2000/xmlns/')
          const inExtension = stack.some(item => item.local === 'extLst')
          if (tag.local === 'AlternateContent' || tag.uri === 'http://schemas.openxmlformats.org/markup-compatibility/2006' && tag.local !== 'Ignorable') rejectExtension()
          if (tag.local === 'extLst') {
            if (name !== 'xl/styles.xml' || parent?.local !== 'styleSheet' || inExtension || attrs.length) rejectExtension()
          } else if (inExtension) {
            if (parent?.local === 'extLst' && tag.local === 'ext' && tag.uri === 'http://schemas.openxmlformats.org/spreadsheetml/2006/main') {
              const id = attrs.find(attr => attr.local === 'uri')?.value
              if (attrs.length !== 1 || !['{EB79DEF2-80B8-43e5-95BD-54CBDDF9020C}', '{9260A510-F301-46a8-8635-F512D64BE5F5}'].includes(id ?? '')) rejectExtension()
            } else if (parent?.local === 'ext') {
              const slicer = parent.extensionId === '{EB79DEF2-80B8-43e5-95BD-54CBDDF9020C}'
              if (tag.local !== (slicer ? 'slicerStyles' : 'timelineStyles') || tag.uri !== (slicer ? 'http://schemas.microsoft.com/office/spreadsheetml/2009/9/main' : 'http://schemas.microsoft.com/office/spreadsheetml/2010/11/main') || attrs.length !== 1 || attrs[0]?.local !== (slicer ? 'defaultSlicerStyle' : 'defaultTimelineStyle') || attrs[0]?.value !== (slicer ? 'SlicerStyleLight1' : 'TimeSlicerStyleLight1')) rejectExtension()
            } else rejectExtension()
          }
          const extensionId = tag.local === 'ext' ? attrs.find(attr => attr.local === 'uri')?.value : undefined
          stack.push({ local: tag.local, uri: tag.uri, ...(extensionId === undefined ? {} : { extensionId }) })
        }
        if (!name.endsWith('.rels') || tag.local !== 'Relationship') return
        if (attributes.TargetMode === 'External' && (!attributes.Type?.endsWith('/hyperlink') || !/^(?:https?:\/\/|mailto:|#)/iu.test(attributes.Target ?? ''))) throw new TypeError('Office 文件引用了不受支持的外部内容')
      })
      parser.on('closetag', () => { stack.pop() })
      parser.on('text', value => { if (format === 'xlsx' && stack.some(item => item.local === 'extLst') && value.trim()) rejectExtension() })
      parser.write(xml).close()
    }
  }
  return { format, bytes }
}

/** Extraction runs in-process after validation; an empty document is distinct from a parser failure. */
export async function editableDocumentText(format: DocumentFormat, bytes: Uint8Array): Promise<string> {
  if (format === 'markdown') return new TextDecoder().decode(bytes)
  if (format === 'html') return htmlDocumentText(new TextDecoder().decode(bytes))
  if (format === 'xlsx') {
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load(bytes as never)
    if (workbook.worksheets.length > 50 || workbook.worksheets.some(sheet => sheet.rowCount > 10_000 || sheet.columnCount > 256)) throw new RangeError('在线表格支持最多 50 张工作表、每表 10,000 行和 256 列')
    const text: string[] = []
    workbook.eachSheet(sheet => {
      text.push(sheet.name)
      sheet.eachRow(row => { const cells: string[] = []; row.eachCell(cell => cells.push(cell.text)); text.push(cells.join('\t')) })
    })
    return text.join('\n')
  }
  const xml = strFromU8(unzipSync(bytes)['word/document.xml']!), parts: string[] = []
  const parser = new SaxesParser({ xmlns: true })
  let inText = false
  parser.on('opentag', tag => { if (tag.local === 't') inText = true; if (tag.local === 'tab') parts.push('\t') })
  parser.on('text', value => { if (inText) parts.push(value) })
  parser.on('closetag', tag => { if (tag.local === 't') inText = false; if (['p', 'tr', 'br'].includes(tag.local)) parts.push('\n') })
  parser.write(xml).close()
  return parts.join('')
}
