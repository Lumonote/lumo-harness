import { useEffect, useMemo, useRef, useState } from 'react'
import { lazySurface } from './lazy-surface.tsx'
import { marked } from 'marked'
import { cleanDocumentHtml, type EditableFormat } from './library-document-formats.ts'

export interface DocumentEditorHandle { bytes(): Promise<Uint8Array<ArrayBuffer>>; backupBytes?(): Promise<Uint8Array<ArrayBuffer>> }
export interface DocumentEditorProps { bytes: Uint8Array<ArrayBuffer>; format: EditableFormat; filename: string; disabled: boolean; onChange(): void; onReady(handle: DocumentEditorHandle): void; onSave(): void; onError(message: string): void; onUnavailable(): void }

const WordEditor = lazySurface<DocumentEditorProps>(() => import('./library-word-editor.tsx').then(m => m.WordEditor), { label: 'Word 编辑器', failed: props => props.onUnavailable() })
const SheetEditor = lazySurface<DocumentEditorProps>(() => import('./library-sheet-editor.tsx').then(m => m.SheetEditor), { label: 'Excel 编辑器', failed: props => props.onUnavailable() })
export function LibraryFormatEditor(props: DocumentEditorProps) {
  return props.format === 'docx' ? <WordEditor {...props} /> : props.format === 'xlsx' ? <SheetEditor {...props} /> : <TextEditor {...props} />
}
function TextEditor({ bytes, format, disabled, onChange, onReady }: DocumentEditorProps) {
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
