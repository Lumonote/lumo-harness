/** Fixed-size Lumo orb. Only the neural field inside its silhouette moves. */
export const GLOW_DURATION = 2400
const LOGO_URL = new URL('./lumo-logo.png', import.meta.url).href
const TAU = Math.PI * 2
const ORB_DIAMETER = 88
// A deterministic field avoids flicker and per-frame random allocations.
const nodes = Array.from({ length: 52 }, (_, index) => {
  const y = 1 - 2 * (index + .5) / 52
  const radius = Math.sqrt(1 - y * y)
  const angle = index * 2.399963229728653
  return { x: Math.cos(angle) * radius, y, z: Math.sin(angle) * radius }
})
const links = nodes.flatMap((node, index) => nodes.slice(index + 1).flatMap((other, offset) =>
  Math.hypot(node.x - other.x, node.y - other.y, node.z - other.z) < .62 ? [[index, index + offset + 1]] : []))

export function paintLumoFrame(context, image, seconds, width, height, activity = 0) {
  const size = Math.max(0, Math.min(ORB_DIAMETER, width - 16, height - 16))
  const radius = size / 2
  const cx = width / 2, cy = height / 2
  context.clearRect(0, 0, width, height)
  if (!size) return
  context.save()
  // Fixed clipping boundary, independent of time and interaction intensity.
  context.beginPath()
  context.arc(cx, cy, radius, 0, TAU)
  context.clip()
  context.fillStyle = '#061521'
  context.fill()
  context.globalAlpha = .22
  // Crop the brand mark's empty outer disc; keep the actual neural sphere.
  context.drawImage(image, 88, 88, 336, 336, cx - radius, cy - radius, size, size)
  context.globalAlpha = 1
  const light = context.createRadialGradient(cx - radius * .3, cy - radius * .35, 0, cx, cy, radius)
  light.addColorStop(0, 'rgba(20, 124, 155, .36)')
  light.addColorStop(.7, 'rgba(4, 39, 66, .2)')
  light.addColorStop(1, 'rgba(2, 10, 25, .6)')
  context.fillStyle = light
  context.fill()

  // Fine ribbons circulate within a stationary sphere, with no container transform.
  for (let ribbon = 0; ribbon < 9; ribbon++) {
    context.beginPath()
    for (let step = 0; step <= 64; step++) {
      const t = step / 64
      const latitude = (t - .5) * Math.PI
      const turn = ribbon * .19 + seconds * .34 + t * 4.1
      const envelope = Math.cos(latitude) * radius * .91
      const x = cx + Math.sin(turn) * envelope
      const y = cy + Math.sin(latitude) * radius * .87 + Math.sin(turn * 1.5 + seconds * .23) * envelope * .15
      if (!step) context.moveTo(x, y)
      else context.lineTo(x, y)
    }
    context.strokeStyle = ribbon < 5 ? `rgba(81, 218, 244, ${.22 + activity * .12})` : `rgba(155, 165, 255, ${.3 + activity * .12})`
    context.lineWidth = .45
    context.stroke()
  }

  const turn = seconds * .19, tilt = .3
  const cos = Math.cos(turn), sin = Math.sin(turn)
  const projected = nodes.map(node => {
    const x = node.x * cos + node.z * sin
    const z = node.z * cos - node.x * sin
    return { x: cx + x * radius * .89, y: cy + (node.y * Math.cos(tilt) - z * Math.sin(tilt)) * radius * .89,
      depth: (node.y * Math.sin(tilt) + z * Math.cos(tilt) + 1) / 2 }
  })
  for (const [index, [from, to]] of links.entries()) {
    const a = projected[from], b = projected[to]
    const depth = (a.depth + b.depth) / 2
    context.beginPath()
    context.moveTo(a.x, a.y)
    context.lineTo(b.x, b.y)
    context.strokeStyle = `rgba(95, 203, 237, ${.06 + depth * .2})`
    context.lineWidth = .45
    context.stroke()
    // Signals travel along selected connections rather than flashing the whole orb.
    if (index % 5 !== 0) continue
    const t = (seconds * .3 + index * .137) % 1
    context.beginPath()
    context.arc(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, .65, 0, TAU)
    context.fillStyle = `rgba(194, 246, 255, ${(.35 + depth * .5 + activity * .15) * Math.sin(t * Math.PI)})`
    context.fill()
  }
  for (const node of projected) {
    context.beginPath()
    context.arc(node.x, node.y, .38 + node.depth * .55, 0, TAU)
    context.fillStyle = `rgba(175, 236, 255, ${.2 + node.depth * .75})`
    context.fill()
  }
  context.restore()
  context.beginPath()
  context.arc(cx, cy, radius - .5, 0, TAU)
  context.strokeStyle = 'rgba(103, 211, 241, .4)'
  context.lineWidth = .7
  context.stroke()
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
  let previousTime = null
  let seconds = 0
  let idleTimer
  let pendingPlay = false
  let width = 144
  let height = 144
  let dpr = 1
  const cancelFrame = () => {
    if (raf !== undefined) view.cancelAnimationFrame(raf)
    raf = undefined
    previousTime = null
  }
  const cancelIdle = () => {
    if (idleTimer !== undefined) view.clearTimeout(idleTimer)
    idleTimer = undefined
  }
  const drawable = () => !disposed && !failed && !paused && !doc.hidden && loaded
  function paint(activity = 0) {
    if (!loaded || disposed) return
    paintLumoFrame(context, image, seconds, width, height, activity)
  }
  function hold() { if (!doc.hidden) paint() }
  function animate() {
    if (drawable() && !reduced && raf === undefined) raf = view.requestAnimationFrame(tick)
  }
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
    if (!drawable() || reduced) return
    if (previousTime !== null) seconds += Math.min((now - previousTime) / 1000, .1)
    previousTime = now
    const progress = started === null ? 0 : (now - started) / GLOW_DURATION
    if (started !== null && progress >= 1) { started = null; scheduleIdle() }
    if (now - lastFrame >= 1000 / 24 - .5) {
      paint(started === null ? 0 : Math.sin(Math.PI * Math.max(0, Math.min(1, progress))))
      lastFrame = now
    }
    animate()
  }
  function play() {
    if (disposed || failed || paused || doc.hidden || started !== null) return
    cancelIdle()
    if (!loaded) { pendingPlay = true; return }
    if (reduced) { hold(); return }
    started = view.performance.now()
    lastFrame = -Infinity
    animate()
  }
  function stop() {
    pendingPlay = false
    started = null
    if (reduced || !drawable()) cancelFrame()
    hold()
    animate()
    scheduleIdle()
  }
  function pause(value) {
    if (paused === value) return
    paused = value
    if (value) { cancelFrame(); cancelIdle(); started = null; hold() }
    else { hold(); animate(); scheduleIdle() }
  }
  function resize() {
    if (disposed) return
    width = canvas.clientWidth || 144
    height = canvas.clientHeight || 144
    dpr = Math.min(view.devicePixelRatio || 1, 2)
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
    context.setTransform(dpr, 0, 0, dpr, 0, 0)
    if (started === null || reduced) hold()
  }
  function visibility() {
    if (doc.hidden) { cancelFrame(); cancelIdle(); started = null }
    else { hold(); animate(); scheduleIdle() }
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
      animate()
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
