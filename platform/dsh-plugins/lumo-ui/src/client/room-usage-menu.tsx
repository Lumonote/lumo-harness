import { useEffect, useId, useRef, useState } from 'react'
import type { EngineUsage, RoomUsage, UsageWindow } from '../../../acp-engines/src/room-usage.ts'
import { acpTimedCall } from './acp-timed-request.ts'
import { ChatButton } from './chat-button.tsx'
import { CloseIcon, NextIcon, RefreshIcon } from './chat-icons.tsx'
import { EngineLogo } from './engine-logo.tsx'
import './room-usage-menu.css'

type Props = { roomId: string; engines: readonly { id: string; label: string }[] }
const percent = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })

function resetIn(value: string | undefined, now: number) {
  const minutes = Math.ceil((Date.parse(value ?? '') - now) / 60_000)
  if (!Number.isFinite(minutes)) return ''
  if (minutes <= 0) return '重置时间已到，请刷新'
  const hours = Math.floor(minutes / 60), days = Math.floor(hours / 24)
  if (days) return `${days}天 ${hours % 24}小时后重置`
  return hours ? `${hours}小时 ${minutes % 60}分钟后重置` : `${minutes}分钟后重置`
}

function updated(value: string | undefined, now: number) {
  const minutes = Math.floor((now - Date.parse(value ?? '')) / 60_000)
  if (!Number.isFinite(minutes)) return ''
  if (minutes < 1) return '刚刚更新'
  return minutes < 60 ? `${minutes} 分钟前更新` : `更新于 ${new Date(value!).toLocaleString()}`
}

function UsageBar({ window, compact = false }: { window: UsageWindow; compact?: boolean }) {
  const { usedPercent, label } = window
  return <span className="lumo-quota-bar" {...(compact ? { 'aria-hidden': true } : {
    role: 'meter', 'aria-label': label + '已用', 'aria-valuenow': usedPercent, 'aria-valuemin': 0, 'aria-valuemax': 100,
  })}><span style={{ width: `${usedPercent}%` }} /></span>
}

function UsagePanel({ roomId, engines, close, id }: Props & { close(): void; id: string }) {
  const [items, setItems] = useState<EngineUsage[]>([])
  const [active, setActive] = useState('')
  const [now, setNow] = useState(Date.now)
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(true), [error, setError] = useState('')
  const dialog = useRef<HTMLDivElement>(null)
  useEffect(() => {
    dialog.current?.focus({ preventScroll: true })
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller
    setBusy(true); setError('')
    void acpTimedCall<RoomUsage>(`/lumo/api/acp/rooms/${encodeURIComponent(roomId)}/usage`, { signal }, 15_000, '读取使用量超时，请重试。')
      .then(result => {
        if (signal.aborted) return
        if (!Array.isArray(result.engines)) throw new Error('未能读取群组使用量。')
        const unique = new Map<string, EngineUsage>()
        for (const engine of result.engines) {
          const windows = engine.windows.filter(w => Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100)
          unique.set(engine.engineId, { ...engine, windows })
        }
        setItems([...unique.values()]); setNow(Date.now())
      })
      .catch(reason => { if (!signal.aborted) setError(reason instanceof Error ? reason.message : '使用量暂不可用。') })
      .finally(() => { if (!signal.aborted) setBusy(false) })
    return () => controller.abort()
  }, [roomId, revision])
  const title = (engine: EngineUsage) => engines.find(item => item.id === engine.engineId)?.label ?? engine.engineId
  const selected = items.find(item => item.engineId === active) ?? items.find(item => item.windows.length) ?? items[0]
  const refresh = () => setRevision(n => n + 1)
  return <div ref={dialog} id={id} className="lumo-room-usage" role="dialog" aria-label="群组使用量" tabIndex={-1}>
    <header>
      <strong>使用量</strong><span>本群工具 · 账号额度</span>
      <button type="button" aria-label="刷新使用量" title="刷新使用量" disabled={busy} onClick={refresh}><RefreshIcon size={16} /></button>
      <button type="button" aria-label="关闭使用量" title="关闭使用量" onClick={close}><CloseIcon size={16} /></button>
    </header>
    {busy ? <p role="status">正在读取使用量…</p> : null}
    {error ? <p role="alert">{items.length ? '刷新失败，仍显示上次结果。' : ''}{error} <button type="button" onClick={refresh}>重试</button></p> : null}
    {selected ? <div className="lumo-quota-content">
      <div className="lumo-quota-list" role="group" aria-label="本群工具">
        {items.map(item => {
          // Highlight the most consumed window, never average unrelated limits.
          const peak = item.windows.reduce<UsageWindow | undefined>((a, b) => !a || b.usedPercent > a.usedPercent ? b : a, undefined)
          return <button type="button" key={item.engineId} aria-pressed={item === selected} onClick={() => setActive(item.engineId)}>
            <EngineLogo engineId={item.engineId} small />
            <span><b>{title(item)}</b>{item.plan ? <span> · {item.plan}</span> : null}
              {peak ? <span className="lumo-quota-cycle">{[peak.label, resetIn(peak.resetsAt, now)].filter(Boolean).join(' · ')}</span> : null}
            </span>
            {peak ? <><UsageBar window={peak} compact /><b>{percent.format(peak.usedPercent)}%</b></> : <span>用量不可用</span>}
            <NextIcon size={14} />
          </button>
        })}
      </div>
      <section aria-label={title(selected) + ' 用量详情'} className="lumo-quota-detail" aria-live="polite">
        <header><EngineLogo engineId={selected.engineId} small /><strong>{title(selected)}</strong>
          <span title={selected.updatedAt}>{updated(selected.updatedAt, now)}</span></header>
        {selected.windows.length ? selected.windows.map((window, i) => <div key={i}>
          <b>{window.label}</b><b>已用 {percent.format(window.usedPercent)}%</b>
          <UsageBar window={window} />
          {window.resetsAt ? <span title={new Date(window.resetsAt).toLocaleString()}>{resetIn(window.resetsAt, now)}</span> : null}
        </div>) : <p>{selected.reason || '该工具暂未提供账号额度。'}</p>}
      </section>
    </div> : !busy && !error ? <p role="status">本群暂无可查看的工具。</p> : null}
  </div>
}

export function RoomUsageMenu(props: Props) {
  const id = useId(), container = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const close = () => { setOpen(false); container.current?.querySelector('button')?.focus() }
  useEffect(() => {
    if (!open) return
    const outside = (event: Event) => { if (!container.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [open])
  return <div className="lumo-quota-control" ref={container} onKeyDown={event => {
    if (open && event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); close() }
  }}>
    <ChatButton variant="ghost" type="button" aria-expanded={open} aria-haspopup="dialog" aria-controls={open ? id : undefined}
      onClick={() => setOpen(value => !value)}>使用量</ChatButton>
    {open ? <UsagePanel {...props} id={id} close={close} /> : null}
  </div>
}
