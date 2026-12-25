import { Fragment, memo, useMemo, useState, type ReactNode } from 'react'
import type { DiffReviewEntry } from '../../../../shared/seam-contracts/diff-attribution.ts'
import { diffHunks } from './diff-hunks.ts'
import { useListWindow } from './list-window.tsx'

/** Build only for expanded files. A page can cross hunk boundaries. Each
 * original header is repeated in full so line offsets stay unambiguous. */
const DiffTable = memo(({ entry }: { entry: DiffReviewEntry }) => {
  const { ranges, total } = useMemo(() => {
    let total = 0
    const ranges = diffHunks(entry.before, entry.after).map(hunk => {
      const offset = total
      total += hunk.lines.length
      return { hunk, offset, end: total }
    })
    return { ranges, total }
  }, [entry])
  const page = useListWindow(total, entry.file + ' 变更行', { size: 120 })
  return <>
    {page.controls}
    <div className="lumo-diff-scroll" key={page.start}><table aria-label={`${entry.file} 代码变更`}>
      <thead><tr><th>原行</th><th>新行</th><th>变更</th></tr></thead>
      <tbody>{ranges.filter(range => range.end > page.start && range.offset < page.end).map(({ hunk, offset }) => <Fragment key={offset}>
        <tr className="lumo-diff-hunk"><td colSpan={3}><code>@@ -{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},{hunk.newCount} @@</code></td></tr>
        {hunk.lines.slice(Math.max(0, page.start - offset), page.end - offset).map((line, i) => <tr className={`lumo-diff-${line.kind}`} key={i}
          title={line.kind === 'context' ? undefined : `Agent ${entry.agent_id} · ${entry.model_id} · ${entry.session_id}`}>
          <td>{line.oldLine ?? ''}</td><td>{line.newLine ?? ''}</td>
          <td><code>{line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ' '}{line.text}</code></td>
        </tr>)}
      </Fragment>)}</tbody>
    </table></div>
  </>
})

export function DiffEntry({ entry, single, children }: { entry: DiffReviewEntry; single: boolean; children: ReactNode }) {
  const [state, setState] = useState({ single, expanded: single, visited: single })
  if (state.single !== single) setState({ single, expanded: single, visited: single || state.visited })
  return <details className="lumo-diff-entry" open={state.expanded} onToggle={event => {
    const expanded = event.currentTarget.open
    if (state.expanded !== expanded) setState({ single, expanded, visited: expanded || state.visited })
  }}>
    <summary><b>{entry.file}</b><span>{entry.agent_id} · {entry.provider_id}/{entry.model_id}</span></summary>
    <p className="lumo-diff-source">会话 {entry.session_id} · 工具 {entry.tool} · 调用 {entry.call_id} · 记录 {entry.seq}{entry.version_digest ? ` · 版本 ${entry.version_digest.slice(0, 12)}` : ''}</p>
    {state.expanded ? <DiffTable entry={entry} /> : null}
    {/* Keep comment drafts and in-flight writes when the user folds the table. */}
    {state.visited ? children : null}
  </details>
}
