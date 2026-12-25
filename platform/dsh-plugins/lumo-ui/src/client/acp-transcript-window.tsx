import { useCallback, useLayoutEffect, useMemo, useState } from 'react'
import type { TranscriptItem } from './acp-session-state.ts'
import type { ToolItem } from './agent-execution-content.tsx'
import { useChatScroll } from './agent-chat-message.tsx'
import './list-window.css'

type Block = { kind: 'tools'; items: ToolItem[]; indices: number[] } | { kind: 'item'; item: TranscriptItem; index: number }
interface Range { scope: string; start: number; end: number; focus?: { index: number; request: number } }
const pageSize = 48

/** Consecutive tool calls form one block with their own nested window.
 * Keep the original event indices so a jump also opens the right tool page. */
function groupMessages(items: TranscriptItem[]) {
  const blocks: Block[] = []
  items.forEach((item, index) => {
    const last = blocks.at(-1)
    if (item.kind !== 'tool') blocks.push({ kind: 'item', item, index })
    else if (last?.kind === 'tools') { last.items.push(item); last.indices.push(index) }
    else blocks.push({ kind: 'tools', items: [item], indices: [index] })
  })
  return blocks
}

/** Follow the newest messages until the reader scrolls up or selects a page. */
export function useTranscriptWindow(items: TranscriptItem[], scope: string) {
  const groups = useMemo(() => groupMessages(items), [items])
  const total = groups.length
  const [range, setRange] = useState<Range>()
  const parked = range?.scope === scope && range.start < total ? range : undefined
  if (range && !parked) setRange(undefined)
  const start = parked?.start ?? Math.max(0, total - pageSize), end = Math.min(total, parked?.end ?? total)
  const scroll = useChatScroll(total > pageSize && parked ? parked : items, scope)
  const focus = parked?.focus
  const locate = useCallback((index: number) => {
    const block = groups.findIndex(group => group.kind === 'tools' ? group.indices.includes(index) : group.index === index)
    if (block < 0) return
    const start = Math.floor(block / pageSize) * pageSize
    setRange(previous => ({ scope, start, end: start + pageSize, focus: { index, request: (previous?.focus?.request ?? 0) + 1 } }))
  }, [groups, scope])
  useLayoutEffect(() => {
    if (!parked) return
    const el = scroll.ref.current
    if (!el) return
    if (focus) {
      const element = el.querySelector<HTMLElement>(`[data-activity-index="${focus.index}"]`)
      element?.scrollIntoView?.({ block: 'start' }); element?.focus({ preventScroll: true })
    } else if (parked.end < total || parked.start === 0) el.scrollTop = 0
  }, [parked, focus, scroll.ref])
  const move = (from: number, to: number) => setRange({ scope, start: Math.max(0, from), end: to })
  const latest = () => {
    setRange(undefined)
    const el = scroll.ref.current
    if (el) { el.scrollTop = el.scrollHeight; scroll.onScroll() }
  }
  const onScroll = () => {
    scroll.onScroll()
    const el = scroll.ref.current
    if (!el || total <= pageSize) return
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    if (!atEnd && !parked) move(start, end)
    if (atEnd && parked && !focus && parked.end === total) setRange(undefined)
  }
  const controls = total > pageSize ? <div className="lumo-list-window" role="group" aria-label="会话消息翻页">
    <button type="button" disabled={!start} onClick={() => move(start - pageSize, start)}>更早消息</button>
    <span>{start + 1}–{end} / {total} 组</span>
    <button type="button" disabled={end === total} onClick={() => end + pageSize === total ? latest() : move(end, Math.min(total, end + pageSize))}>较新消息</button>
    <button type="button" disabled={!parked} onClick={latest}>回到最新</button>
  </div> : null
  return { blocks: groups.slice(start, end), scroll: { ref: scroll.ref, onScroll }, focus, locate, controls, start,
    showFirst: () => move(0, pageSize) }
}
