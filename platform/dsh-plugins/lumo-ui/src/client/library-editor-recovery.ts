import { useEffect, useRef, useState } from 'react'
import type { KnowledgeLibraryFile } from './surface-types.ts'
import { decodeDocumentContent, editableFormat } from './library-document-formats.ts'

interface Source { editorIdentity: string; file: KnowledgeLibraryFile }
interface LocalCopy { bytes: Uint8Array<ArrayBuffer>; compatible: boolean; savedAt: number; requestId?: string }
const lifetime = 8 * 60 * 60 * 1000
const maxSize = 8 * 1024 * 1024
const storageKey = (id: string) => 'lumo:library-draft:v1:' + id
const unavailable = '本标签页未能备份最新修改，请下载草稿。'

function encode(bytes: Uint8Array) {
  if (bytes.byteLength > maxSize) throw Error('Draft exceeds the online document limit')
  const chunks = []
  for (let i = 0; i < bytes.length; i += 16_384) chunks.push(String.fromCharCode(...bytes.subarray(i, i + 16_384)))
  return btoa(chunks.join(''))
}

function forget(id: string) {
  try { sessionStorage.removeItem(storageKey(id)) } catch { /* Storage may be disabled. */ }
}

// Never offer a recovery copy until the server has authorized a fresh read.
// Different revisions are download-only so recovery cannot hide a conflict.
export function readEditorCopy({ file, editorIdentity }: Source): LocalCopy | null {
  try {
    const raw = sessionStorage.getItem(storageKey(file.docId))
    if (!raw) return null
    const copy = JSON.parse(raw)
    const age = Date.now() - copy.savedAt
    if (file.canEdit && copy.actor === editorIdentity && copy.id === file.docId &&
        copy.format === editableFormat(file.filename) && Number.isSafeInteger(copy.savedAt) && age >= 0 && age < lifetime &&
        typeof copy.content === 'string' && copy.content.length <= Math.ceil(maxSize / 3) * 4 &&
        (copy.requestId === undefined || typeof copy.requestId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(copy.requestId))) {
      const bytes = decodeDocumentContent(copy.content)
      if (bytes.length <= maxSize) return {
        bytes, savedAt: copy.savedAt, requestId: copy.requestId,
        compatible: copy.revision === file.revision && copy.sha256 === file.sha256,
      }
    }
  } catch { /* Corrupt or unavailable tab storage cannot prevent opening the original. */ }
  forget(file.docId)
  return null
}

export function saveEditorCopy({ file, editorIdentity }: Source, bytes: Uint8Array, requestId?: string) {
  if (!file.canEdit) throw Error('Cannot checkpoint a read-only document')
  sessionStorage.setItem(storageKey(file.docId), JSON.stringify({
    id: file.docId, actor: editorIdentity, format: editableFormat(file.filename), revision: file.revision,
    sha256: file.sha256, savedAt: Date.now(), content: encode(bytes), requestId,
  }))
}

/** Opt-in, tab-scoped recovery. Late serialization must never recreate a deleted draft. */
export function useEditorRecovery(docId: string) {
  const [enabled, setEnabled] = useState(false)
  const [offer, setOffer] = useState<LocalCopy | null>(null)
  const [message, setMessage] = useState('')
  const generation = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pending = useRef<Promise<void> | undefined>(undefined)

  const pause = () => { ++generation.current; clearTimeout(timer.current); timer.current = undefined }
  useEffect(() => pause, [])
  const clear = () => { pause(); forget(docId); setOffer(null); setMessage('') }
  const inspect = (source: Source) => { pause(); setOffer(readEditorCopy(source)) }
  const write = (source: Source, bytes: Uint8Array, requestId?: string) => {
    try {
      saveEditorCopy(source, bytes, requestId)
      setMessage('已在此标签页备份 ' + new Date().toLocaleTimeString())
    } catch { setMessage(unavailable) }
  }
  const schedule = (source: Source, serialize: () => Promise<Uint8Array<ArrayBuffer>>) => {
    if (timer.current) return
    const token = generation.current
    // Coalesce edits at most once per interval, even during uninterrupted typing.
    timer.current = setTimeout(() => {
      // Keep one slot reserved until the previous export finishes. Large
      // workbooks may take longer than this interval to serialize.
      pending.current = (pending.current ?? Promise.resolve()).then(async () => {
        if (token !== generation.current) return
        timer.current = undefined
        try {
          const bytes = await serialize()
          if (token === generation.current) write(source, bytes)
        } catch { if (token === generation.current) setMessage(unavailable) }
      })
    }, 1200)
  }
  return { enabled, setEnabled, offer, setOffer, inspect, schedule, write, message, clear, pause, pending }
}
