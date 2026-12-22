import { onRuntimeStatus, runtimeStatus } from './runtime-status.ts'

/** Schedule from completion so a slow response never queues a second poll.
 * A handled failure can return false to request the same backoff as a rejection. */
export function visiblePoll(read: () => Promise<void | boolean>, interval: number, refreshEvents: readonly string[] = []): () => void {
  let timer: number | undefined
  let pending = false, stopped = false, delay = interval
  let status = runtimeStatus()
  const visible = () => !stopped && !document.hidden && (status ? status === 'ready' : navigator.onLine !== false)
  const run = async () => {
    if (pending || !visible()) return
    pending = true
    let ok = false
    try { ok = await read() !== false }
    catch { /* The view owns the error message. Retry below. */ }
    finally {
      pending = false
      delay = ok ? interval : Math.min(delay * 2, interval * 8)
      if (visible()) timer = window.setTimeout(run, delay)
    }
  }
  const resume = () => {
    window.clearTimeout(timer)
    if (visible()) void run()
  }
  const restored = (event: PageTransitionEvent) => { if (event.persisted) resume() }
  const unsubscribe = onRuntimeStatus(value => { status = value; resume() })
  window.addEventListener('pageshow', restored)
  document.addEventListener('visibilitychange', resume)
  for (const name of refreshEvents) window.addEventListener(name, resume)
  window.addEventListener('offline', resume)
  window.addEventListener('online', resume)
  resume()
  return () => {
    stopped = true
    window.clearTimeout(timer)
    window.removeEventListener('pageshow', restored)
    unsubscribe()
    document.removeEventListener('visibilitychange', resume)
    for (const name of refreshEvents) window.removeEventListener(name, resume)
    window.removeEventListener('offline', resume)
    window.removeEventListener('online', resume)
  }
}
