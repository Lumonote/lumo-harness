import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import './inline-terminal-screen.css'

type Grid = { cols: number; rows: number }
type Frame = { type: 'snapshot'; info: Grid; screen: string } | { type: 'output'; data: string }
type Snapshot = {
  phase: string
  writable: boolean
  info?: Grid & {
    cwd: string; origin: string; control: string; shell: { path: string }
    state: string; exitCode?: number | null; error?: string
  } | undefined
  environment?: { maxCols: number; maxRows: number; scrollback: number } | undefined
  render?: { revision: number; frame: Frame } | undefined
  error?: string | undefined
}

/** Public subset of a DSH webTerminals.view() occurrence. The owner alone closes its PTY. */
export interface InlineTerminalModel {
  state: { getSnapshot(): Snapshot; subscribe(notify: () => void): () => void }
  mount(): () => void
  acknowledge(revision: number): void
  resize(cols: number, rows: number): void
  write(data: string, typed: boolean): void
  close(): Promise<void>
  connect?(): void
  refresh?(): Promise<void>
}

// xterm sends keyboard data and terminal protocol responses through the same event.
const gestures = ['keydown', 'beforeinput', 'paste', 'compositionend', 'drop', 'mousedown', 'touchstart'] as const
function bindInput(node: HTMLElement, terminal: Terminal, model: InlineTerminalModel) {
  const listeners = new AbortController()
  const capture = { signal: listeners.signal, capture: true }
  let gestureAt = -Infinity
  const gesture = () => { gestureAt = performance.now() }
  for (const name of gestures) node.addEventListener(name, gesture, capture)

  // Some IMEs commit text after xterm's deferred textarea diff (xterm.js #5835).
  // Only deliver missing final text, never a composition preview or a duplicate.
  let imeKey = false
  const pending = new Map<number, string>()
  node.addEventListener('keydown', event => { imeKey = event.keyCode === 229 }, capture)
  node.addEventListener('keyup', () => { imeKey = false }, capture)
  node.addEventListener('input', event => {
    const text = event.data
    if (!imeKey || event.isComposing || event.inputType !== 'insertText' || !text) return
    const timer = window.setTimeout(() => {
      if (pending.delete(timer) && model.state.getSnapshot().writable) terminal.input(text, true)
    }, 0)
    pending.set(timer, text)
  }, capture)
  const input = terminal.onData(data => {
    for (const [timer, text] of pending) {
      if (data.includes(text)) { window.clearTimeout(timer); pending.delete(timer); break }
    }
    const typed = performance.now() - gestureAt < 250 && data !== '\x1b[I' && data !== '\x1b[O'
    if (model.state.getSnapshot().writable) model.write(data, typed)
  })
  return () => {
    listeners.abort()
    input.dispose()
    for (const timer of pending.keys()) window.clearTimeout(timer)
  }
}

function terminalStatus({ phase, info, error, writable }: Snapshot) {
  if (info?.state === 'exited') return info.exitCode == null ? '终端已退出' : '终端已退出，退出码 ' + info.exitCode
  if (phase === 'closed' || phase === 'closing') return '终端已关闭'
  if (phase === 'disconnected') return '终端连接已断开'
  if (phase === 'failed' || info?.state === 'failed') return error || info?.error || '无法连接终端'
  if (phase !== 'connected') return '正在连接终端…'
  return writable ? '' : '终端只读'
}

export function InlineTerminalScreen({ model, visible }: { model: InlineTerminalModel; visible: boolean }) {
  const host = useRef<HTMLDivElement>(null)
  const emulator = useRef<{ terminal: Terminal; measure: () => void } | undefined>(undefined)
  const state = useSyncExternalStore(model.state.subscribe, model.state.getSnapshot)
  const status = terminalStatus(state)
  const canRetry = (state.phase === 'failed' || state.phase === 'disconnected') && state.info?.state !== 'exited'
    && (state.info ? !!model.connect : !!model.refresh)
  const retry = () => { if (state.info) model.connect?.(); else void model.refresh?.() }

  useLayoutEffect(() => {
    const node = host.current!
    const terminal = new Terminal({ disableStdin: true, cursorBlink: true, minimumContrastRatio: 4.5 })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(node)
    terminal.textarea?.setAttribute('aria-label', '终端输入')
    const unbind = bindInput(node, terminal, model)
    // The host snapshot must first be parsed at the grid size that produced it.
    let screenReady = false
    const measure = () => {
      if (!screenReady || !node.clientWidth || !node.clientHeight) return
      const { environment, writable } = model.state.getSnapshot()
      if (!writable || !environment) return
      const size = fit.proposeDimensions()
      if (!size) return
      const cols = Math.min(size.cols, environment.maxCols)
      const rows = Math.min(size.rows, environment.maxRows)
      if (!(cols >= 2 && rows >= 1)) return
      terminal.resize(cols, rows)
      model.resize(cols, rows)
    }
    const theme = () => {
      const { color: foreground, backgroundColor: background, fontFamily, fontSize } = getComputedStyle(node)
      if (terminal.options.theme?.foreground !== foreground || terminal.options.theme?.background !== background) {
        terminal.options.theme = { foreground, background, cursor: foreground, cursorAccent: background,
          selectionBackground: foreground, selectionForeground: background }
      }
      if (terminal.options.fontFamily !== fontFamily) terminal.options.fontFamily = fontFamily
      const pixels = parseFloat(fontSize)
      if (pixels > 0 && terminal.options.fontSize !== pixels) terminal.options.fontSize = pixels
      measure()
    }
    const palette = new MutationObserver(theme)
    palette.observe(document.documentElement, { attributes: true })
    palette.observe(document.body, { attributes: true })
    theme()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    emulator.current = { terminal, measure }

    // Consume frames independently of visibility and React rendering. The host
    // waits for the parser acknowledgement before sending the next frame.
    const detach = model.mount()
    let revision = 0
    let disposed = false
    const render = () => {
      const { render: next, environment } = model.state.getSnapshot()
      if (!next || next.revision <= revision) return
      revision = next.revision
      const { frame } = next
      if (frame.type === 'snapshot') {
        screenReady = false
        terminal.reset()
        if (environment) terminal.options.scrollback = environment.scrollback
        terminal.resize(frame.info.cols, frame.info.rows)
      }
      terminal.write(frame.type === 'snapshot' ? frame.screen : frame.data, () => {
        if (disposed || revision !== next.revision) return
        if (frame.type === 'snapshot') screenReady = true
        model.acknowledge(next.revision)
        if (frame.type === 'snapshot') measure()
      })
    }
    const unsubscribe = model.state.subscribe(render)
    render()
    return () => {
      disposed = true
      unsubscribe()
      detach()
      palette.disconnect()
      observer.disconnect()
      unbind()
      terminal.dispose()
      emulator.current = undefined
    }
  }, [model])

  useLayoutEffect(() => {
    const { terminal, measure } = emulator.current!
    terminal.options.disableStdin = !state.writable
    if (state.info && !state.writable) terminal.resize(state.info.cols, state.info.rows)
    else if (visible) measure()
  }, [model, visible, state.writable, state.info?.cols, state.info?.rows])

  useLayoutEffect(() => {
    const { terminal } = emulator.current!
    if (visible && state.writable) terminal.focus()
    else terminal.blur()
  }, [model, visible, state.writable])

  return <section className="lumo-inline-terminal" aria-label="终端" hidden={!visible}>
    {status && <div className="lumo-inline-terminal-status" role="status">
      <span>{status}</span>
      {canRetry && <button type="button" onClick={retry}>重新连接</button>}
    </div>}
    <div className="lumo-inline-terminal-host" ref={host} />
  </section>
}
