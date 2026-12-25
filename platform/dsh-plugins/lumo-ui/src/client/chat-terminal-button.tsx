import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { useChatTerminal } from './chat-terminal.ts'
import { AddIcon } from './chat-icons.tsx'
import { EngineLogo } from './engine-logo.tsx'
import './chat-terminal-button.css'

type Props = { addTab?: boolean; switchView?: { visible: boolean; resume?: (() => void) | undefined }; cwd?: string | undefined; engineIds?: readonly string[] | undefined; native?: boolean; sessionId?: string | undefined }
type Terminal = NonNullable<ReturnType<typeof useChatTerminal>>
type Tool = { id: string; label: string }
const TerminalIcon = () => <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
  strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
  <rect x="2.5" y="3.5" width="19" height="17" rx="3.5" /><path d="m7 8 4 4-4 4m6 0h4" />
</svg>

export function ChatTerminalButton(props: Props) {
  const terminal = useChatTerminal()
  return terminal ? <TerminalLauncher key={JSON.stringify([props.cwd, props.sessionId])} {...props} terminal={terminal} /> : null
}

function TerminalLauncher({ terminal, addTab, switchView, cwd, engineIds, native, sessionId }: Props & { terminal: Terminal }) {
  const id = useId(), anchor = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null)
  const launchRequest = useRef<AbortController | undefined>(undefined)
  useLayoutEffect(() => () => launchRequest.current?.abort(), [])
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false)
  const [tools, setTools] = useState<Tool[]>(), [revision, setRevision] = useState(0)
  const [error, setError] = useState(''), [loadError, setLoadError] = useState('')
  const preferred = new Set(engineIds?.map(id => id === 'codex-acp' ? 'codex' : id))
  const ordered = tools?.slice().sort((a, b) => Number(preferred.has(b.id)) - Number(preferred.has(a.id)))
  const close = () => { setOpen(false); anchor.current?.focus({ preventScroll: true }) }

  useEffect(() => {
    if (!open) return
    let active = true
    setTools(undefined); setLoadError('')
    void terminal.tools().then(result => {
      if (active) setTools(result)
    }).catch(reason => {
      if (active) setLoadError(reason instanceof Error ? reason.message : '读取命令行工具失败')
    })
    return () => { active = false }
  }, [open, terminal, revision])

  useLayoutEffect(() => {
    const button = anchor.current, list = menu.current
    if (!open || !button || !list) return
    // Portal out of the chat scroller. Align to the trigger, opening upwards
    // for the native composer and downwards for a conversation header.
    const place = () => {
      const box = button.getBoundingClientRect(), gap = 6, edge = 8
      const above = box.top - gap, below = window.innerHeight - box.bottom - gap
      const upwards = above > below
      const left = native ? box.left : box.right - list.offsetWidth
      list.style.left = Math.max(edge, Math.min(left, window.innerWidth - list.offsetWidth - edge)) + 'px'
      list.style.top = upwards ? 'auto' : box.bottom + gap + 'px'
      list.style.bottom = upwards ? window.innerHeight - box.top + gap + 'px' : 'auto'
      list.style.maxHeight = Math.max(0, Math.min(420, Math.max(above, below) - edge)) + 'px'
    }
    const outside = (e: Event) => {
      if (!button.contains(e.target as Node) && !list.contains(e.target as Node)) setOpen(false)
    }
    place()
    list.querySelector('button')?.focus({ preventScroll: true })
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [open, native])

  const launch = async (engineId?: string) => {
    if (busy) return
    if (!native && !cwd?.trim()) { setError('请先选择项目文件夹。'); return }
    setBusy(true); setError('')
    const inline = (addTab || switchView) && terminal.inline
    if (inline) setOpen(false)
    const request = launchRequest.current = new AbortController()
    try {
      await terminal.open({ cwd, engineId, sessionId, signal: request.signal,
        ...(inline ? { presentation: 'primary', label: tools?.find(t => t.id === engineId)?.label ?? 'Shell' } : {}) })
      setOpen(false)
    } catch (reason) { if (inline) setOpen(true); setError(reason instanceof Error ? reason.message : '打开终端失败，请重试。') }
    finally { launchRequest.current = undefined; setBusy(false) }
  }
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation()
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault()
      close(); return
    }
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (!buttons.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
    buttons[next]?.focus()
  }
  return <>
    <button type="button" className={switchView ? 'lumo-terminal-switch' : `lumo-terminal-trigger${native ? ' is-native' : ''}`} ref={anchor}
      aria-label={addTab ? '新建终端' : switchView ? '终端' : '打开终端'} title={addTab ? '在当前项目新建终端' : switchView?.resume ? '返回终端' : '打开终端'}
      aria-pressed={switchView?.visible} aria-haspopup={switchView?.resume ? undefined : 'menu'}
      aria-expanded={switchView?.resume ? undefined : open} aria-controls={open ? id : undefined}
      disabled={busy} onClick={() => {
        if (switchView?.resume) { switchView.resume(); return }
        setError(''); setOpen(value => !value)
      }}>{addTab ? <AddIcon size={16} /> : <TerminalIcon />}{switchView ? '终端' : null}</button>
    {open ? createPortal(<div ref={menu} className="lumo-terminal-menu" role="menu" id={id} aria-label="选择终端" aria-busy={busy}
      onKeyDown={keyDown} onClick={event => event.stopPropagation()}>
      <button type="button" role="menuitem" tabIndex={-1} aria-disabled={busy} onClick={() => void launch()} title={cwd}>
        <TerminalIcon /><span>打开项目终端</span>
      </button>
      {error ? <p role="alert">{error}</p> : null}
      {busy ? <p role="status">正在打开终端…</p> : null}
      {loadError ? <><p role="alert">{loadError}</p><button type="button" role="menuitem" tabIndex={-1}
        onClick={() => setRevision(n => n + 1)}>重新读取工具</button></> : !ordered ? <p role="status">正在读取工具…</p>
        : ordered.length ? <div role="group" aria-label="命令行工具">
          {ordered.map(tool => <button type="button" role="menuitem" tabIndex={-1} key={tool.id} aria-disabled={busy}
            title={tool.label} onClick={() => void launch(tool.id)}>
            <EngineLogo engineId={tool.id} small /><span>{tool.label}</span>{preferred.has(tool.id) ? <small>当前</small> : null}
          </button>)}
        </div> : null}
    </div>, document.body) : null}
  </>
}
