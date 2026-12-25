import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

// Keep one continuous scrollbar. Short lists need neither observers nor placeholders.
// A block contains whole projects or a run of conversations inside one large project.
const blockSize = 24
export function historyBlocks<T>(items: T[], render: (item: T) => ReactNode, options: {
  virtual: boolean; selected: number; first: boolean; children?: (item: T) => number
}) {
  if (!options.virtual || items.length <= blockSize) return items.map(render)
  const blocks: ReactNode[] = []
  for (let start = 0; start < items.length;) {
    let end = start, rows = 0
    while (end < items.length) {
      const weight = 1 + (options.children?.(items[end]!) ?? 0)
      if (end > start && rows + weight > blockSize) break
      rows += weight
      end++
    }
    const batch = items.slice(start, end)
    const headings = options.children ? batch.length : 0
    const current = start <= options.selected && options.selected < end
    blocks.push(<HistoryBlock key={start} rows={rows - headings} headings={headings}
      keep={current || options.first && !start} render={() => batch.map(render)} />)
    start = end
  }
  return blocks
}

function HistoryBlock({ rows, headings, keep, render }: {
  rows: number; headings: number; keep: boolean; render(): ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined')
  const visible = keep || near
  const backwards = useRef(false)
  useLayoutEffect(() => {
    const block = ref.current!
    if (typeof IntersectionObserver === 'undefined') return
    const root = block.closest('.lumo-conversation-catalog') ?? block.closest('.lumo-chat-history-sections')
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting || (!block.contains(document.activeElement) && !block.querySelector('.lumo-history-popover'))) {
        setNear(!!entry?.isIntersecting)
      }
    }, { root, rootMargin: '400px 0px' })
    observer.observe(block)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    if (!visible || document.activeElement !== ref.current) return
    const buttons = ref.current!.querySelectorAll<HTMLButtonElement>('button:enabled')
    buttons[backwards.current ? buttons.length - 1 : 0]?.focus()
  }, [visible])
  // Tab or Shift+Tab can reach a block before the observer's next callback.
  return <div ref={ref} tabIndex={visible ? undefined : 0} onFocus={visible ? undefined : event => {
    backwards.current = !!(event.relatedTarget instanceof Node && (event.currentTarget.compareDocumentPosition(event.relatedTarget) & Node.DOCUMENT_POSITION_FOLLOWING))
    setNear(true)
  }} style={visible ? undefined : { height: `calc(${headings} * var(--history-heading) + ${rows} * var(--history-row))` }}>
    {visible ? render() : null}
  </div>
}
