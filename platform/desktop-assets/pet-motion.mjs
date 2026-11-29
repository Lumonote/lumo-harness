/** Lumo companion motion uses the same brand asset as the application. */
export const GLOW_DURATION = 2400
const LOGO_URL = new URL('./lumo-logo.png', import.meta.url).href

export function paintLumoFrame(context, image, progress, width, height) {
  const lift = Math.sin(Math.PI * Math.max(0, Math.min(1, progress)))
  const size = Math.min(width, height) * (.48 + lift * .035)
  context.clearRect(0, 0, width, height)
  context.drawImage(image, (width - size) / 2, (height - size) / 2 - lift * height * .08, size, size)
}

/** Own only temporary Canvas resources; hidden, paused and reduced-motion surfaces do no frame work. */
export function mountLumoMotion(view, { onIdle = () => {} } = {}) {
  const doc = view.document
  const canvas = doc.getElementById('whale-canvas')
  const media = view.matchMedia?.('(prefers-reduced-motion: reduce)')
  let context
  try { context = canvas?.getContext('2d') } catch { /* A static Lumo mark remains available without Canvas. */ }
  if (!context) return { play() {}, stop() {}, pause() {}, dispose() {} }
  const image = new view.Image()
  let loaded = false
  let disposed = false
  let failed = false
  let paused = false
  let reduced = media?.matches === true
  let raf
  let started = null
  let lastFrame = -Infinity
  let idleTimer
  let pendingPlay = false
  let width = 320
  let height = 250
  let dpr = 1
  const cancelFrame = () => {
    if (raf !== undefined) view.cancelAnimationFrame(raf)
    raf = undefined
  }
  const cancelIdle = () => {
    if (idleTimer !== undefined) view.clearTimeout(idleTimer)
    idleTimer = undefined
  }
  const drawable = () => !disposed && !failed && !paused && !doc.hidden && loaded
  function paint(progress) {
    if (!loaded || disposed) return
    paintLumoFrame(context, image, progress, width, height)
  }
  function hold() { if (!doc.hidden) paint(0) }
  function scheduleIdle(delay = 10500) {
    cancelIdle()
    if (!drawable() || reduced) return
    idleTimer = view.setTimeout(() => {
      idleTimer = undefined
      if (drawable() && !reduced && started === null) onIdle()
    }, delay)
  }
  function tick(now) {
    raf = undefined
    if (!drawable() || reduced || started === null) return
    const progress = (now - started) / GLOW_DURATION
    if (progress >= 1) { started = null; hold(); scheduleIdle(); return }
    if (now - lastFrame >= 1000 / 24 - .5) {
      paint(progress)
      lastFrame = now
    }
    raf = view.requestAnimationFrame(tick)
  }
  function play() {
    if (disposed || failed || paused || doc.hidden || started !== null) return
    cancelIdle()
    if (!loaded) { pendingPlay = true; return }
    if (reduced) { hold(); return }
    started = view.performance.now()
    lastFrame = -Infinity
    cancelFrame()
    raf = view.requestAnimationFrame(tick)
  }
  function stop() {
    pendingPlay = false
    started = null
    cancelFrame()
    hold()
    scheduleIdle()
  }
  function pause(value) {
    if (paused === value) return
    paused = value
    if (value) { cancelFrame(); cancelIdle(); started = null; hold() }
    else { hold(); scheduleIdle() }
  }
  function resize() {
    if (disposed) return
    width = canvas.clientWidth || 320
    height = canvas.clientHeight || 250
    dpr = Math.min(view.devicePixelRatio || 1, 2)
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
    context.setTransform(dpr, 0, 0, dpr, 0, 0)
    if (started === null || reduced) hold()
  }
  function visibility() {
    if (doc.hidden) { cancelFrame(); cancelIdle(); started = null }
    else { hold(); scheduleIdle() }
  }
  function preference(event) {
    reduced = event.matches
    stop()
  }
  const sizeObserver = view.ResizeObserver ? new view.ResizeObserver(resize) : null
  sizeObserver?.observe(canvas)
  view.addEventListener('resize', resize)
  doc.addEventListener('visibilitychange', visibility)
  media?.addEventListener?.('change', preference)
  function fail() {
    failed = true
    cancelFrame()
    cancelIdle()
    canvas.dataset.failed = 'true'
    image.onload = image.onerror = null
    image.removeAttribute('src')
  }
  image.onload = () => {
    if (disposed) return
    try {
      if (image.naturalWidth !== 512 || image.naturalHeight !== 512) throw Error('invalid_lumo_logo')
      loaded = true
      resize()
      canvas.dataset.ready = 'true'
      if (pendingPlay) { pendingPlay = false; play() }
      else scheduleIdle(600)
    } catch { loaded = false; fail() }
  }

  image.onerror = fail
  resize()
  image.src = LOGO_URL
  return {
    play, stop, pause,
    dispose() {
      if (disposed) return
      disposed = true
      cancelFrame()
      cancelIdle()
      image.onload = image.onerror = null
      image.removeAttribute('src')
      loaded = false
      canvas.width = canvas.height = 0
      sizeObserver?.disconnect()
      view.removeEventListener('resize', resize)
      doc.removeEventListener('visibilitychange', visibility)
      media?.removeEventListener?.('change', preference)
    },
  }
}
