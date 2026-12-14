/** Schedule from completion so a slow response never queues a second poll.
 * A handled failure can return false to request the same backoff as a rejection. */
export function visiblePoll(read: () => Promise<void | boolean>, interval: number): () => void {
  let timer: number | undefined
  let pending = false, stopped = false, delay = interval
  const visible = () => !stopped && !document.hidden && navigator.onLine !== false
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
  document.addEventListener('visibilitychange', resume)
  window.addEventListener('offline', resume)
  window.addEventListener('online', resume)
  resume()
  return () => {
    stopped = true
    window.clearTimeout(timer)
    document.removeEventListener('visibilitychange', resume)
    window.removeEventListener('offline', resume)
    window.removeEventListener('online', resume)
  }
}
