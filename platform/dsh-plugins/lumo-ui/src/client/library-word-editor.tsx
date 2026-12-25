import { useRef, useState } from 'react'
import { blankDocumentBytes } from '@docx-editor.dev/core'
import type { DocumentEditorProps as Props } from './library-format-editors.tsx'
import type { ComponentType, RefAttributes } from 'react'
import { DocxEditor, type DocxEditorProps, type DocxEditorRef } from '@docx-editor.dev/react'
import zhCN from '@docx-editor.dev/i18n/zh-CN'
// The React adapter stylesheet only forwards a package @import. Use the complete
// public core stylesheet so the shell's inline-CSS bundle includes every rule.
import '@docx-editor.dev/core/styles/editor.css'
const TypedDocxEditor = DocxEditor as unknown as ComponentType<DocxEditorProps & RefAttributes<DocxEditorRef>>
export function blankWord() { return new Uint8Array(blankDocumentBytes()) }
export function WordEditor({ bytes, filename, disabled, onChange, onReady, onSave, onError, onUnavailable }: Props) {
  const ref = useRef<DocxEditorRef>(null), ready = useRef(false)
  const [failed, setFailed] = useState(false)
  if (failed) return <div role="alert">Word 文档打开失败。<button onClick={() => setFailed(false)}>重试打开 Word</button></div>
  return <div className="lumo-word-editor"><p>支持 Word 正文和格式编辑；分页为估算，最终版式请在 Word 中核对。</p><TypedDocxEditor ref={ref} document={bytes} title={filename} mode={disabled ? 'view' : 'edit'} i18n={zhCN} locale="zh-CN" colorMode="light" menu={false}
    openFailure={{ onDismiss: () => { ready.current = false; onUnavailable(); setFailed(true) } }}
    onReady={() => { ready.current = true; onReady({ async bytes() { const result = await ref.current?.save(); if (!result) throw new Error('Word 编辑器尚未就绪'); return new Uint8Array(result) } }) }}
    onChange={() => { if (ready.current) onChange() }} onSave={onSave} onOpen={() => onError('请先关闭编辑器，再从资料库选择其他文件。')} /></div>
}
