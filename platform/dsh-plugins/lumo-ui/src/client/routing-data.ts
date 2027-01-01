import { useEffect, useState } from 'react'
import type { EngineUsage } from '../../../acp-engines/src/room-usage.ts'
import { scopeKey, type SessionIdentity } from './acp-session-state.ts'
import { acpTimedCall } from './acp-timed-request.ts'
import { modes, validRate, type Mode, type Rate } from './smart-routing.ts'

type Preferences = { mode: Mode; rates: Record<string, Rate> }
export function useRoutingPreferences(identity: string) {
  const storageKey = 'lumo.routing.v1:' + identity
  const [warning, warn] = useState('')
  const [prefs, set] = useState<Preferences>(() => {
    const defaults: Preferences = { mode: 'balanced', rates: {} }
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as Preferences | null
      if (saved && Object.hasOwn(modes, saved.mode)) defaults.mode = saved.mode
      defaults.rates = Object.fromEntries(Object.entries(saved?.rates ?? {}).filter(([key, rate]) =>
        key.length <= 768 && key.startsWith('[') && validRate(rate)).slice(-256))
    } catch { /* Private browsing and invalid data use defaults. */ }
    return defaults
  })
  const commit = (next: Preferences) => {
    set(next)
    try { localStorage.setItem(storageKey, JSON.stringify(next)); warn('') }
    catch { warn('浏览器无法保存偏好，本次选择仅在面板打开时有效。') }
  }
  return { ...prefs, warning, setMode: (mode: Mode) => commit({ ...prefs, mode }),
    setRate: (key: string, value?: Rate) => {
      const rates = { ...prefs.rates }
      delete rates[key]
      if (validRate(value)) rates[key] = value
      commit({ ...prefs, rates: Object.fromEntries(Object.entries(rates).slice(-256)) })
    } }
}

export function useQuota(identity: string, roomId?: string) {
  const [round, reload] = useState(0)
  const [items, setItems] = useState<EngineUsage[]>([])
  const [status, setStatus] = useState<'reading'|'ready'|'failed'|'mismatch'>('reading')
  const [now, tick] = useState(Date.now)
  useEffect(() => {
    const controller = new AbortController()
    const timer = setInterval(() => tick(Date.now()), 15_000)
    const path = roomId ? '/lumo/api/acp/rooms/' + encodeURIComponent(roomId) + '/usage' : '/lumo/api/acp/engines/usage'
    setStatus('reading')
    void acpTimedCall<{ identity: SessionIdentity; engines: EngineUsage[] }>(path, {
      signal: controller.signal, cache: 'no-store',
    }, 15_000, '读取额度超时').then(result => {
      if (controller.signal.aborted) return
      if (!result.identity || scopeKey(result.identity) !== identity) { setStatus('mismatch'); return }
      if (!Array.isArray(result.engines)) throw Error()
      const unique = new Map<string, EngineUsage>()
      for (const item of result.engines) {
        if (!item || typeof item.engineId !== 'string' || unique.has(item.engineId) || !Array.isArray(item.windows)) throw Error()
        unique.set(item.engineId, item)
      }
      tick(Date.now()); setItems([...unique.values()]); setStatus('ready')
    }).catch(error => {
      if (!controller.signal.aborted) setStatus(error?.status === 401 ? 'mismatch' : 'failed')
    })
    return () => { clearInterval(timer); controller.abort() }
  }, [roomId, identity, round])
  return { now, status, items, refresh: () => { setStatus('reading'); reload(r => r + 1) } }
}
