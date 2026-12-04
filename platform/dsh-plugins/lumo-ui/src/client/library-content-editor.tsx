import { useEffect, useRef, useState } from 'react'
import { ApiError, api } from './api.ts'
import { LibraryFormatEditor, type DocumentEditorHandle } from './library-format-editors.tsx'
import { decodeDocumentContent, downloadDocument, editableFormat } from './library-document-formats.ts'
import type { KnowledgeLibraryFile } from './surface-types.ts'
import { useFocusTrap } from './focus-trap.ts'
import { BEFORE_NAVIGATE_EVENT } from './surface-navigation.ts'
import { useLibraryEditorIdentity } from './library-editor-identity.ts'
import './library-content-editor.css'

type Request = (path: string, init?: RequestInit) => Promise<any>
interface Snapshot { editorIdentity: string; file: KnowledgeLibraryFile; content: string; version?: { revision: number } }
interface Pending { bytes: Uint8Array<ArrayBuffer>; headers: Record<string, string> }
function validSnapshot(value: Snapshot, id: string): boolean {
  return value?.file?.docId === id && Number.isSafeInteger(value.file.revision) && value.file.revision! > 0 && /^[a-f0-9]{64}$/u.test(value.file.sha256) && typeof value.file.canEdit === 'boolean' && typeof value.content === 'string'
}
export function LibraryContentEditor({ docId, request = api, onClose, onSaved }: { docId: string; request?: Request; onClose(): void; onSaved(): void | Promise<void> }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null), [bytes, setBytes] = useState<Uint8Array<ArrayBuffer> | null>(null)
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false), [loading, setLoading] = useState(true), [dirty, setDirty] = useState(false), [ready, setReady] = useState(false), [blocked, setBlocked] = useState(false), [uncertain, setUncertain] = useState(false)
  const [versions, setVersions] = useState<Array<{ revision: number; authorUserId: string; createdAt: string }> | null>(null)
  const [editorKey, setEditorKey] = useState(0)
  const handle = useRef<DocumentEditorHandle | null>(null), pending = useRef<Pending | null>(null), working = useRef(false), changed = useRef(false), sequence = useRef(0), root = useRef<HTMLDivElement>(null), saveAction = useRef<() => void>(() => {})
  const identity = useLibraryEditorIdentity(request, () => {
    ++sequence.current; pending.current = null; handle.current = null; changed.current = false
    setSnapshot(null); setBytes(null); setVersions(null); setDirty(false); setReady(false); setBusy(false); setLoading(false); setUncertain(false); setBlocked(true); setNotice('')
    setError('登录身份已变化或已失效。此页面的文档与草稿已清除，请关闭后重新打开。')
  })
  useFocusTrap(root, true)
  const base = `/lumo/api/knowledge/library/files/${encodeURIComponent(docId)}`
  const markDirty = () => { changed.current = true; setDirty(true); setNotice('') }
  const confirmDiscard = () => !changed.current && !pending.current || window.confirm('当前草稿尚未确认保存。关闭或重新读取会丢弃草稿；可先下载草稿。继续吗？')
  const load = async (revision?: number) => {
    if (working.current || identity.lost.current || !confirmDiscard()) return
    const generation = ++sequence.current
    setLoading(true); setError(''); setNotice(''); setReady(false); handle.current = null
    try {
      const editorIdentity = await identity.check(); if (!editorIdentity || generation !== sequence.current) return
      const response = await request(`${base}/${revision === undefined ? 'editor' : `versions/${revision}`}`, { headers: { 'X-Lumo-Editor-Identity': editorIdentity }, signal: AbortSignal.timeout(45_000) }) as Snapshot
      if (generation !== sequence.current) return
      if (!identity.verify(response) || !await identity.check() || generation !== sequence.current) return
      if (!validSnapshot(response, docId) || revision !== undefined && response.version?.revision !== revision) throw new Error('文档版本响应无效，请重新读取。')
      if (!editableFormat(response.file.filename)) throw new Error('此文件不支持在线编辑。')
      setSnapshot(response); setBytes(decodeDocumentContent(response.content)); setReady(false); handle.current = null; setEditorKey(value => value + 1)
      pending.current = null; setUncertain(false); setBlocked(false); changed.current = revision !== undefined; setDirty(revision !== undefined)
      if (revision !== undefined) setNotice(`已把 v${revision} 加载为草稿；保存会创建新版本。`)
    } catch (reason) { identity.reject(reason); if (generation === sequence.current) { setError(reason instanceof Error ? reason.message : String(reason)); if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) setBlocked(true) } }
    finally { if (generation === sequence.current) setLoading(false) }
  }
  useEffect(() => { void load(); return () => { ++sequence.current } }, [docId])
  useEffect(() => {
    let approved = false
    const allowExit = () => { if (working.current) return false; if (approved) return true; if (!confirmDiscard()) return false; approved = true; queueMicrotask(() => { approved = false }); return true }
    const beforeUnload = (event: BeforeUnloadEvent) => { if (changed.current || pending.current) { event.preventDefault(); event.returnValue = '' } }
    const outside = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || root.current?.contains(event.target) || !event.target.closest('button,a,[role="tab"]')) return
      if (!allowExit()) { event.preventDefault(); event.stopImmediatePropagation() }
    }
    const shortcut = (event: KeyboardEvent) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); event.stopPropagation(); saveAction.current() } }
    const navigate = (event: Event) => { if (!allowExit()) event.preventDefault() }
    window.addEventListener('beforeunload', beforeUnload); document.addEventListener('click', outside, true); document.addEventListener('keydown', shortcut, true)
    window.addEventListener(BEFORE_NAVIGATE_EVENT, navigate)
    return () => { window.removeEventListener('beforeunload', beforeUnload); document.removeEventListener('click', outside, true); document.removeEventListener('keydown', shortcut, true); window.removeEventListener(BEFORE_NAVIGATE_EVENT, navigate) }
  }, [])
  const save = async () => {
    if (working.current || loading || blocked || identity.lost.current || !snapshot?.file.canEdit || !handle.current || !changed.current && !pending.current) return
    working.current = true; setBusy(true); setError(''); setNotice('')
    const generation = sequence.current
    try {
      const editorIdentity = await identity.check(); if (!editorIdentity || generation !== sequence.current) return
      if (!pending.current) {
        const content = await handle.current.bytes()
        if (content.byteLength > 8 * 1024 * 1024) throw new ApiError(413, '在线编辑文件上限为 8 MiB', 'too large')
        pending.current = { bytes: content, headers: { 'X-Lumo-Editor-Identity': editorIdentity, 'Content-Type': 'application/octet-stream', 'X-Lumo-Expected-Revision': String(snapshot.file.revision), 'X-Lumo-Expected-Sha256': snapshot.file.sha256, 'X-Lumo-Save-Id': crypto.randomUUID() } }
      }
      if (generation !== sequence.current || identity.lost.current) return
      setUncertain(true)
      const response = await request(`${base}/editor`, { method: 'PUT', body: pending.current.bytes, headers: pending.current.headers, signal: AbortSignal.timeout(45_000) }) as { editorIdentity: string; file: KnowledgeLibraryFile; content?: string }
      if (generation !== sequence.current) return
      if (!identity.verify(response) || !await identity.check() || generation !== sequence.current) return
      if (response?.file?.docId !== docId || response.file.revision !== snapshot.file.revision! + 1 || !/^[a-f0-9]{64}$/u.test(response.file.sha256)) throw new Error('保存回执无效，本次保存状态尚未确认。')
      setSnapshot({ ...snapshot, file: { ...response.file, canEdit: response.file.canEdit ?? true } }); pending.current = null; changed.current = false; setDirty(false); setUncertain(false); setVersions(null)
      if (typeof response.content === 'string') { setBytes(decodeDocumentContent(response.content)); setEditorKey(value => value + 1) }
      setNotice(`已保存 v${response.file.revision}，正文和检索来源已同步。`)
      try { await onSaved() } catch { setNotice(`已保存 v${response.file.revision}；目录刷新失败，可稍后刷新。`) }
    } catch (reason) {
      identity.reject(reason)
      if (generation !== sequence.current) return
      const status = reason instanceof ApiError ? reason.status : 0
      if ([400, 401, 403, 404, 409, 413, 415, 507].includes(status)) { pending.current = null; setUncertain(false); setBlocked([401, 403, 404, 409].includes(status)) }
      else setUncertain(pending.current !== null)
      setError(`${reason instanceof Error ? reason.message : String(reason)}${status === 409 ? '；草稿已保留。下载草稿后可读取最新版本并合并。' : status === 403 ? '；草稿已保留，可下载。' : ''}`)
    } finally { working.current = false; if (generation === sequence.current) setBusy(false) }
  }
  saveAction.current = () => { void save() }
  const exportDraft = async () => {
    const generation = sequence.current
    try { if (!await identity.check() || generation !== sequence.current) return; const value = pending.current?.bytes ?? await handle.current?.bytes(); if (value && snapshot && await identity.check() && generation === sequence.current) downloadDocument(value, snapshot.file.filename) }
    catch (reason) { identity.reject(reason); if (generation === sequence.current) setError(String((reason as Error).message)) }
  }
  const history = async () => {
    const generation = sequence.current
    try { const editorIdentity = await identity.check(); if (!editorIdentity || generation !== sequence.current) return; const result = await request(`${base}/versions`, { headers: { 'X-Lumo-Editor-Identity': editorIdentity } }); if (generation === sequence.current && identity.verify(result) && await identity.check() && generation === sequence.current) { if (!Array.isArray(result.versions)) throw new Error('历史版本响应无效'); setVersions(result.versions) } }
    catch (reason) { identity.reject(reason); if (generation === sequence.current) setError(String((reason as Error).message)) }
  }
  const format = snapshot && editableFormat(snapshot.file.filename)
  return <div ref={root} className="lumo-content-editor-overlay" role="dialog" aria-modal="true" aria-label="在线编辑资料正文">
    <header><div><strong>{snapshot?.file.filename ?? '正在打开文档'}</strong><span>{snapshot ? `v${snapshot.file.revision} · ${dirty ? '有未保存草稿' : '已保存'}` : ''}</span></div><div className="lumo-document-toolbar">
      <button disabled={busy || loading || identity.checking || !ready || blocked || !snapshot?.file.canEdit || !dirty && !uncertain} onClick={() => void save()}>{busy ? '正在保存…' : uncertain ? '重试本次保存' : '保存并更新检索'}</button>
      <button disabled={busy || identity.checking || !ready} onClick={() => void exportDraft()}>下载草稿</button><button disabled={busy || loading || identity.lost.current} onClick={() => void history()}>历史版本</button><button disabled={busy || loading || identity.lost.current} onClick={() => void load()}>读取最新版本</button><button disabled={busy} onClick={() => { if (confirmDiscard()) onClose() }}>关闭编辑器</button>
    </div></header>
    <p className="lumo-editor-save-note">草稿仅保留在当前页面；点击保存才会创建新版本并更新检索。多人同时修改会提示版本冲突。</p>
    {identity.error ? <p role="alert">{identity.error}<button onClick={() => void identity.check()}>重新验证登录身份</button></p> : null}
    {error ? <p role="alert">{error}</p> : null}{notice ? <p role="status">{notice}</p> : null}{uncertain ? <p role="status">保存结果尚未确认。编辑暂时锁定；重试会使用同一请求和相同内容。</p> : null}
    {snapshot && !snapshot.file.canEdit ? <p>你当前只有查看权限。</p> : null}
    {versions ? <aside className="lumo-document-history" aria-label="历史版本"><button onClick={() => setVersions(null)}>收起历史版本</button>{versions.map(version => <div key={version.revision}>v{version.revision} · {version.authorUserId} · {version.createdAt}<button disabled={busy || loading || identity.lost.current} onClick={() => void load(version.revision)}>载入 v{version.revision} 为草稿</button></div>)}</aside> : null}
    <div hidden={identity.checking && !identity.lost.current}>
    {loading ? <p>正在读取文档和当前权限…</p> : bytes && format && snapshot ? <LibraryFormatEditor key={editorKey} bytes={bytes} format={format} filename={snapshot.file.filename} disabled={busy || identity.checking || uncertain || blocked || !snapshot.file.canEdit}
      onChange={markDirty} onReady={value => { handle.current = value; setReady(true) }} onSave={() => void save()} onError={setError} /> : identity.lost.current ? null : <button onClick={() => void load()}>重试读取</button>}
    </div>
  </div>
}
