import { useState } from 'react'
import './list-window.css'

/** Bounded pages preserve selectable text and keyboard navigation in variable-height rows.
 * A jump must materialize its target in this render, before the parent's layout effect. */
export function useListWindow(total: number, label: string, options: {
  scope?: string; request?: string | number | undefined; index?: number; size?: number
} = {}) {
  const { scope = '', index = -1, size = 48 } = options
  // A restored selection can arrive before its directory snapshot. Consume
  // the jump only once the corresponding row is present.
  const request = index >= 0 && index < total ? options.request : undefined
  const [window, change] = useState({ scope, request, page: Math.max(0, Math.floor(index / size)) })
  const last = Math.max(0, Math.ceil(total / size) - 1)
  const initial = scope !== window.scope || request !== window.request
  const page = Math.min(last, initial && (index >= 0 || scope !== window.scope)
    ? Math.max(0, Math.floor(index / size)) : window.page)
  if (initial || page !== window.page) change({ scope, request, page })
  const start = page * size, end = Math.min(total, start + size)
  const move = (next: number) => change({ scope, request, page: next })
  const controls = last > 0 && <div className="lumo-list-window" role="group" aria-label={label + '翻页'}>
    <button type="button" aria-label={label + '上一页'} disabled={!page} onClick={() => move(page - 1)}>上一页</button>
    <span aria-live="polite">{start + 1}–{end} / {total}</span>
    <button type="button" aria-label={label + '下一页'} disabled={page === last} onClick={() => move(page + 1)}>下一页</button>
  </div>
  return { start, end, controls }
}
