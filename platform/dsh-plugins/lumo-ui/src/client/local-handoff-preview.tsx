import { useEffect, useState } from 'react'
import type { RoomView } from '../../../acp-engines/src/role-room-model.ts'
import type { TranscriptItem } from './acp-session-state.ts'
import { recordTiming, timingNow } from './workbench-timing.ts'

type Source = { items: readonly TranscriptItem[] } | { turns: RoomView['turns'] }
type Line = { role: 'user' | 'agent'; text: string }
// Read displayed conversation text only. Never fetch tool records, file contents,
// hidden prompts, approvals or user drafts. Quoted message text still needs human review.
function* conversation(source: Source): Generator<Line> {
  if ('items' in source) {
    for (const item of source.items) {
      if (item.kind === 'text' && (item.role === 'user' || item.role === 'agent') && item.text.trim()) {
        yield { role: item.role, text: item.text }
      }
    }
  } else {
    for (const turn of source.turns) {
      if (turn.text.trim()) yield { role: 'user', text: turn.text }
      for (const step of turn.steps) {
        if (step.state === 'completed' && !step.truncated && step.text?.trim()) yield { role: 'agent', text: step.text }
      }
    }
  }
}

function excerpt(text: string) {
  const clean = text.trim()
  if (clean.length <= 720) return clean
  return clean.slice(0, 720).replace(/[\uD800-\uDBFF]$/u, '') + '…（此段已截短）'
}

export function handoffPreview(source: Source) {
  let first: Line | undefined, latest: Line | undefined
  const tail: Line[] = []
  for (const line of conversation(source)) {
    if (line.role === 'user') { first ??= line; latest = line }
    if (tail.length === 4) tail.shift()
    tail.push(line)
  }
  if (!first || !latest) return ''
  const selected = new Set([first, ...tail])
  if (!selected.has(latest)) return format([first, latest, ...tail])
  return format([...selected])
}

function format(lines: Line[]) {
  const quotes = lines.map(line => (line.role === 'user' ? '用户摘录' : '回复摘录') + '\n' + excerpt(line.text))
  return ['以下为已加载对话的部分原文，可能遗漏约束。请重新核对范围、版本和待办。', ...quotes].join('\n\n')
}

/** Explicit, in-memory opt-in per mounted settings panel. A changed transcript invalidates
 * the old preview synchronously, even before the previous idle callback has been cancelled. */
export function LocalHandoffPreview(props: Source & { occupied: boolean; useText(text: string): void; disabled: boolean }) {
  const [enabled, setEnabled] = useState(false)
  const [result, setResult] = useState<{ source: Source; text: string }>()
  const items = 'items' in props ? props.items : undefined
  const turns = 'turns' in props ? props.turns : undefined
  useEffect(() => {
    setResult(undefined)
    if (!enabled || props.disabled) return
    const source: Source = items ? { items } : { turns: turns! }
    const prepare = () => {
      const start = timingNow()
      setResult({ source, text: handoffPreview(source) })
      recordTiming('summary', start)
    }
    if (typeof window.requestIdleCallback === 'function' && typeof window.cancelIdleCallback === 'function') {
      const id = window.requestIdleCallback(prepare, { timeout: 1000 })
      return () => window.cancelIdleCallback(id)
    }
    const id = window.setTimeout(prepare, 25)
    return () => window.clearTimeout(id)
  }, [enabled, items, turns, props.disabled])
  const current = result && ('items' in result.source ? result.source.items === items : result.source.turns === turns)
  return <div className="lumo-local-summary">
    <label><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />在本机空闲时准备话题摘录</label>
    {enabled && (props.disabled ? <small>等待当前操作结束。</small> : !current ? <small>正在准备…</small> : !result.text
      ? <small>尚未加载可供摘录的用户消息。</small> : <>
        <small>仅提取已加载的首条请求与近期对话，可能含敏感信息。请在创建话题前核对并删减。</small>
        <textarea aria-label="本机摘录预览" rows={5} readOnly value={result.text} />
        <button type="button" disabled={props.occupied} onClick={() => props.useText(result.text)}>
          {props.occupied ? '已保留原摘要，请先手动清空' : '填入摘要草稿'}
        </button>
      </>)}
  </div>
}
