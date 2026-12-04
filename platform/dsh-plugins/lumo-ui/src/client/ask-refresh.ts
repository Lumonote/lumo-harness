export type AskConnectionState = 'live' | 'reconnecting' | 'polling' | 'paused'

const EVENTS = ['ask.created', 'ask.answered', 'ask.rejected', 'ask.expired', 'ask.cancelled', 'ask.consumed']

/** Events are invalidations. Every reconnect catches up from the authorized list. */
export function watchAskUpdates(refresh: () => Promise<void>, onState: (state: AskConnectionState) => void): () => void {
  let stopped = false
  let source: EventSource | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let failures = 0
  let busy = false
  let dirty = false
  const seen = new Set<string>()
  const visible = () => !stopped && document.visibilityState !== 'hidden' && navigator.onLine !== false
  const reload = async () => {
    if (!visible()) return
    if (busy) { dirty = true; return }
    busy = true
    try { await refresh() } catch { /* The panel retains the load error; the next invalidation retries. */ }
    finally {
      busy = false
      if (dirty) { dirty = false; if (visible()) void reload() }
    }
  }
  const disconnect = () => {
    const previous = source
    source = undefined
    previous?.close()
    if (retry !== undefined) clearTimeout(retry)
    retry = undefined
  }
  const connect = () => {
    if (!visible() || source !== undefined) return
    if (typeof EventSource === 'undefined') { onState('polling'); return }
    onState('reconnecting')
    let current: EventSource
    try { current = new EventSource('/lumo/api/asks/events') }
    catch { onState('polling'); return }
    source = current
    current.onopen = () => {
      if (source !== current || !visible()) return
      // A restarted source may reuse IDs. Its full reload is the catch-up boundary.
      seen.clear()
      failures = 0; onState('live'); void reload()
    }
    current.onerror = () => {
      if (source !== current || stopped) return
      disconnect()
      if (!visible()) { onState('paused'); return }
      onState('reconnecting')
      retry = setTimeout(() => { retry = undefined; connect() }, Math.min(1000 * 2 ** Math.min(failures++, 5), 30000))
    }
    for (const type of EVENTS) current.addEventListener(type, event => {
      if (source !== current || !visible()) return
      const id = (event as MessageEvent).lastEventId
      if (id) {
        if (seen.has(id)) return
        seen.add(id)
        if (seen.size > 512) seen.delete(seen.values().next().value!)
      }
      void reload()
    })
  }
  const resume = () => {
    if (!visible()) { disconnect(); onState('paused'); return }
    failures = 0; connect(); void reload()
  }
  // Other Ask sources need refreshes even when the connector event stream is live.
  const poll = setInterval(() => { void reload() }, 30000)
  document.addEventListener('visibilitychange', resume)
  window.addEventListener('online', resume)
  window.addEventListener('offline', resume)
  if (visible()) connect(); else onState('paused')
  return () => {
    stopped = true; dirty = false; disconnect(); clearInterval(poll)
    document.removeEventListener('visibilitychange', resume)
    window.removeEventListener('online', resume)
    window.removeEventListener('offline', resume)
  }
}
