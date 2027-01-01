import { forwardRef, useImperativeHandle, useRef, useState } from 'react'
import { BusyButton, Notice, Section } from './surface-shell.tsx'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
interface Props { request: Request; refresh: () => Promise<void>; reviewOnly?: boolean }
export interface ManifestEditor { open: (id: string) => void }
interface Receipt { id: string; realm: string; version: number; enabled: boolean }
interface Loaded extends Receipt { text: string }

const base = (id: string) => '/lumo/api/connectors/' + encodeURIComponent(id)
const validID = (id: string) => /^[a-zA-Z0-9_.-]{1,128}$/u.test(id) && id !== '.' && id !== '..'
const validReceipt = (value: Receipt, id: string) => value?.id === id && typeof value.realm === 'string' && !!value.realm.trim() &&
  Number.isSafeInteger(value.version) && value.version > 0 && typeof value.enabled === 'boolean'

export const ConnectorManifestPanel = forwardRef<ManifestEditor, Props>(function ConnectorManifestPanel({ request, refresh, reviewOnly }, ref) {
  const panel = useRef<HTMLDivElement>(null)
  const [input, setInput] = useState(() => new URLSearchParams(window.location.search).get('connector') ?? '')
  const [source, setSource] = useState('')
  const [loaded, setLoaded] = useState<Loaded>()
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [reviewed, setReviewed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [mustReload, setMustReload] = useState(false)
  const pending = useRef(false)
  const id = input.trim()
  const dirty = source !== (loaded?.text ?? '')
  const clear = () => { setNotice(''); setError(''); setReviewed(false) }
  const run = async (operation: () => Promise<void>) => {
    if (pending.current) return
    pending.current = true
    clear()
    setBusy(true)
    try { await operation() }
    catch (reason) {
      if (reason instanceof Error && 'status' in reason && reason.status === 409) {
        setLoaded(undefined)
        setMustReload(true)
        setError('连接器已变更，请保留需要的编辑内容，重新读取配置并核对版本。')
      } else setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const read = async (target: string, saved?: Receipt) => {
    const manifest = await request<Receipt>(base(target) + '/manifest')
    if (!validReceipt(manifest, target) || (saved && (manifest.version !== saved.version || saved.realm !== manifest.realm || manifest.enabled))) {
      throw new Error('连接器清单已变化或版本无效，请重新读取配置。')
    }
    const text = JSON.stringify(manifest, null, 2)
    setLoaded({ ...manifest, text })
    setMustReload(false)
    setSource(text)
  }
  const open = (target: string) => {
    if (pending.current || !validID(target)) return
    if (dirty && !window.confirm('读取配置将替换未保存的清单。确认继续？')) return
    panel.current?.focus()
    setInput(target)
    setSource('')
    setLoaded(undefined)
    void run(() => read(target))
  }
  useImperativeHandle(ref, () => ({ open }))
  const submit = async (validate: boolean) => {
    if (reviewOnly || !validID(id) || (!validate && mustReload)) return
    if (!validate && loaded && !window.confirm(`将以停用草稿替换「${id}」v${loaded.version}。已启用的连接器会停用，依赖它的流程将无法调用。确认保存？`)) return
    await run(async () => {
      let parsed: unknown
      try { parsed = JSON.parse(source) } catch { throw new Error('请检查能力清单的 JSON 格式。') }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('能力清单必须为 JSON 对象。')
      const body = JSON.stringify({ ...parsed, id, version: loaded?.version ?? 0, enabled: false })
      if (validate) {
        const result = await request<{ id: string; valid: boolean }>(base(id) + '/validate', { method: 'POST', body })
        if (result?.valid !== true || result.id !== id) throw new Error('未收到有效的校验结果。')
        setNotice('清单校验通过，未保存或启用连接器。')
        return
      }
      const result = await request<Receipt>(base(id) + '/draft', { method: 'PUT', body })
      setLoaded(undefined)
      setMustReload(true)
      if (!validReceipt(result, id) || result.enabled || result.version !== (loaded?.version ?? 0) + 1) {
        throw new Error('无法确认草稿保存结果，请重新读取配置。')
      }
      setNotice(`已保存停用草稿 v${result.version}，请核对网关返回的清单后再启用。`)
      await refresh()
      // Always review the persisted manifest, never the editable request body.
      await read(id, result)
    })
  }
  const enable = async () => {
    if (!loaded || !reviewed || dirty || loaded.enabled || loaded.id !== id) return
    await run(async () => {
      await request(base(id) + '/enable-reviewed', { method: 'POST', body: JSON.stringify({ expectedVersion: loaded.version }) })
      setLoaded(undefined)
      setSource('')
      setNotice(`已启用「${id}」v${loaded.version}。`)
      await refresh()
    })
  }
  return <div ref={panel} tabIndex={-1}><Section className="lumo-cluster-panel" title={reviewOnly ? '审核连接器' : '连接器配置'}
    meta={reviewOnly ? '请先读取已登记的清单' : '新建和更新均保存为停用草稿。编辑已有连接器前请先读取配置。'}>
    {input && !validID(id) && <Notice error>连接器 ID 仅支持字母、数字、点、下划线和短横线。</Notice>}
    {notice && <Notice>{notice}</Notice>}{error && <Notice error>{error}</Notice>}
    <form className="lumo-governance-form lumo-cluster-form" onSubmit={event => { event.preventDefault(); open(id) }}>
      <label>连接器 ID<input required value={input} disabled={busy} maxLength={128} onChange={event => {
        clear()
        setInput(event.target.value)
        setLoaded(undefined)
        setMustReload(false)
        if (reviewOnly || !dirty) setSource('')
      }} /></label>
      <div className="lumo-form-actions"><BusyButton type="submit" className="lumo-secondary" disabled={busy || !validID(id)}>读取配置</BusyButton></div>
      <label className="wide">能力清单<textarea rows={12} value={source} readOnly={reviewOnly} disabled={busy} spellCheck={false}
        maxLength={1048576} onChange={event => { clear(); setSource(event.target.value) }} /></label>
      {!reviewOnly && <div className="lumo-user-form-actions">
        <BusyButton className="lumo-secondary" disabled={busy || !validID(id) || !source.trim()} onClick={() => void submit(true)}>校验清单</BusyButton>
        <BusyButton className="lumo-secondary" disabled={busy || mustReload || !validID(id) || !dirty || !source.trim()} onClick={() => void submit(false)}>保存停用草稿</BusyButton>
      </div>}
    </form>
    {loaded && !dirty && !loaded.enabled && <div className="lumo-form-actions">
      <label className="lumo-cluster-checkbox"><input type="checkbox" checked={reviewed} disabled={busy} onChange={event => setReviewed(event.target.checked)} />
        我已核对 {loaded.realm} / {loaded.id} v{loaded.version} 的目标地址、凭据引用、角色和操作范围</label>
      <BusyButton className="lumo-primary" disabled={busy || !reviewed} onClick={() => void enable()}>确认启用 v{loaded.version}</BusyButton>
    </div>}
  </Section></div>
})
