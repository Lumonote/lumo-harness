import { useState } from 'react'

export type BrowserEvent =
  | { event: 'html' | 'open' | 'type' | 'press'; text: string }
  | { event: 'click' | 'scroll'; x: number; y: number }
  | { event: 'screenshot' }
export interface BrowserFrame { image: string; title: string }

const keys = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']
const labels = {
  html: '加载 HTML', open: '打开网址', type: '输入文本', press: '按键', scroll: '滚动', click: '点击', screenshot: '获取截图',
}
const byteLength = (text: string) => new TextEncoder().encode(text).byteLength
function allowedUrl(value: string, hosts: string[]) {
  if (!/^https?:\/\/[^/\s@\\?#]+(?:[/?#]|$)/iu.test(value) || /[\0\s\\]/u.test(value) || byteLength(value) > 2048) return false
  try {
    const url = new URL(value)
    const port = url.port || (url.protocol === 'https:' ? '443' : '80')
    const host = url.hostname
    return !url.username && !url.password && /^[a-z0-9.-]+$/u.test(host)
      && !/^(?:.*\.)?localhost\.?$|^\d+\.\d+\.\d+\.\d+$/iu.test(host)
      && hosts.some(entry => entry.toLowerCase() === host + ':' + port || (!url.port && entry.toLowerCase() === host))
  } catch { return false }
}

function Frame({ frame, point }: { frame: BrowserFrame; point?: { x: number; y: number } }) {
  return <span className="sb-frame">
    <img width={1024} height={640} src={'data:image/jpeg;base64,' + frame.image}
      alt={'浏览器截图 · ' + (frame.title || '未命名页面')} draggable={false} />
    {point && <span className="sb-point" style={{ left: point.x / 1024 * 100 + '%', top: point.y / 640 * 100 + '%' }} />}
  </span>
}

export function BrowserReview({ command, frame }: { command: BrowserEvent; frame: BrowserFrame | undefined }) {
  return <>
    <strong>{labels[command.event]}</strong>
    {'text' in command && <pre aria-label="待发送内容">{command.text}</pre>}
    {'x' in command && <p>{command.event === 'click' ? '点击位置' : '滚动距离'} · X {command.x} · Y {command.y} 像素</p>}
    {command.event === 'click' && frame && <Frame frame={frame} point={command} />}
    <small>确认后将在远端浏览器中操作并返回截图。输入、按键和点击都可能提交页面数据，请核对目标。</small>
  </>
}

interface BrowserProps {
  frame: BrowserFrame | undefined
  draft: BrowserEvent | undefined
  hosts: string[]
  prepare(command: BrowserEvent): void
}
export function BrowserWorkspace({ frame, hosts, draft, prepare }: BrowserProps) {
  const [event, setEvent] = useState<BrowserEvent['event']>(draft && draft.event !== 'screenshot' ? draft.event : hosts.length ? 'open' : 'html')
  const [text, setText] = useState(draft && 'text' in draft && draft.event !== 'press' ? draft.text : '')
  const [key, setKey] = useState(draft?.event === 'press' ? draft.text : 'Enter')
  const [x, setX] = useState(draft && 'x' in draft ? String(draft.x) : '0')
  const [y, setY] = useState(draft && 'y' in draft ? String(draft.y) : '0')
  const coords = event === 'click' || event === 'scroll'
  const valid = event === 'open' ? allowedUrl(text, hosts)
    : event === 'html' ? text.trim() && !text.includes('\0') && byteLength(text) <= 32768
      : event === 'type' ? text && !text.includes('\0') && byteLength(text) <= 4096
        : coords ? /^-?\d+$/u.test(x) && /^-?\d+$/u.test(y) && (event === 'click'
          ? Number(x) >= 0 && Number(x) < 1024 && Number(y) >= 0 && Number(y) < 640
          : Math.abs(Number(x)) <= 2048 && Math.abs(Number(y)) <= 2048 && (Number(x) || Number(y)))
          : true
  const submit = () => {
    if (!valid) return
    if (event === 'click' || event === 'scroll') prepare({ event, x: Number(x), y: Number(y) })
    else if (event === 'screenshot') prepare({ event })
    else prepare({ event, text: event === 'press' ? key : text })
  }
  return <aside className="sb-browser">
    <header>
      <strong>远端浏览器 · 1024 × 640</strong>
      <button type="button" onClick={() => prepare({ event: 'screenshot' })}>获取截图</button>
    </header>
    {frame && <>
      <small>{frame.title || '未命名页面'} · 点选截图中的位置，确认后才会点击。</small>
      <button className="sb-viewport" type="button" aria-label="在截图上选取点击位置" onClick={e => {
        const rect = e.currentTarget.getBoundingClientRect()
        if (!rect.width || !rect.height || (!e.detail && !e.clientX && !e.clientY)) {
          setEvent('click'); setX('0'); setY('0'); return
        }
        const left = Math.floor(1024 * (e.clientX - rect.left) / rect.width)
        const top = Math.floor(640 * (e.clientY - rect.top) / rect.height)
        if (left >= 0 && top >= 0 && left < 1024 && top < 640) prepare({ event: 'click', x: left, y: top })
      }}><Frame frame={frame} /></button>
    </>}
    <div className="sb-row">
      <label>浏览器操作
        <select aria-label="浏览器操作" value={event} onChange={e => {
          setEvent(e.target.value as BrowserEvent['event']); setText(''); setX('0'); setY(e.target.value === 'scroll' ? '480' : '0')
        }}>
          {(Object.keys(labels) as BrowserEvent['event'][]).filter(k => k !== 'screenshot' && (k !== 'open' || hosts.length))
            .map(k => <option key={k} value={k}>{labels[k]}</option>)}
        </select>
      </label>
      {event === 'press' && <label>键盘按键<select aria-label="键盘按键" value={key} onChange={e => setKey(e.target.value)}>
        {keys.map(k => <option key={k}>{k}</option>)}
      </select></label>}
      {coords && <div className="sb-coords">
        <label>X<input type="number" aria-label="X" value={x} onChange={e => setX(e.target.value)} /></label>
        <label>Y<input type="number" aria-label="Y" value={y} onChange={e => setY(e.target.value)} /></label>
      </div>}
    </div>
    {event === 'open' && <label>网址<input type="url" aria-label="网址" autoComplete="off" placeholder="https://…" value={text} onChange={e => setText(e.target.value)} /></label>}
    {(event === 'html' || event === 'type') && <label>{event === 'html' ? '离线 HTML' : '输入到当前焦点'}
      <textarea aria-label={event === 'html' ? '离线 HTML' : '输入到当前焦点'} rows={4} spellCheck={false} value={text} onChange={e => setText(e.target.value)} />
    </label>}
    <footer>
      <small>{event === 'open' ? '仅允许 HTTP(S) · ' + hosts.join('、')
        : event === 'html' ? '将在新的离线环境中加载，最多 32 KiB。'
          : event === 'type' ? '最多 4 KiB。请勿输入密码或密钥。'
            : event === 'scroll' ? '两轴范围为 ±2048 像素，正值向右、向下。'
              : event === 'click' ? 'X 0–1023 · Y 0–639' : '将按键发送到当前焦点。'}</small>
      <button type="button" className="sb-primary" disabled={!valid} onClick={submit}>{labels[event]}</button>
    </footer>
  </aside>
}
