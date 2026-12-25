import { CodeBlock, DiffBlock, PathLabel } from '@deepseek-ai/dsh-client-ui-primitives'
import { memo, useEffect, useRef, useState } from 'react'
import { useListWindow } from './list-window.tsx'
import { diffCounts, resultSummary } from '../../../acp-engines/src/room-tools.ts'
import { formatDuration } from './room-labels.ts'
import { summarizeToolTitle } from './tool-title.ts'
import type { TranscriptItem } from './acp-session-state.ts'
import './conversation-details.css'
import { toolStateCounts, toolStateLabel } from './tool-status.ts'

export const codeLabels = { copyLabel: '复制', copiedLabel: '已复制', toolbarLabels: { codeLabel: '文本', wrapLabel: '自动换行', unwrapLabel: '取消换行' } }
const status: Record<string, string> = { pending: '等待中', in_progress: '执行中', running: '执行中', completed: '已完成', failed: '失败', cancelled: '已停止' }
const stateIcon = (value: string) => (value === 'completed' ? '✓' : value === 'failed' ? '✕' : value === 'cancelled' ? '⊘' : '◌')
export type ToolItem = Extract<TranscriptItem, { kind: 'tool' }>

/**
 * 一行一条工具调用：状态 · 动作 · 一行目标 · 增删行数 · 结果或耗时。
 *
 * 引擎给的标题常常是整条 shell 命令，直接铺开既难读又占满整屏；这里只把它压成一行，
 * 原文完整保留在 title 属性和展开详情里，不做任何推测性改写。
 */
export const AgentToolResult = memo(({ item, reveal }: { item: ToolItem; reveal?: object | undefined }) => {
  const [open, setOpen] = useState(false)
  useEffect(() => { if (reveal) setOpen(true) }, [reveal])
  const expandable = !!(item.input || item.output || item.diffs?.length || item.locations?.length || item.exitCode !== undefined)
  const { action, target } = summarizeToolTitle(item.title, item.toolKind)
  const { added, removed } = diffCounts(item.diffs)
  const meta = resultSummary(item.output) ?? (item.exitCode !== undefined && item.exitCode !== 0 ? `退出码 ${item.exitCode}` : formatDuration(item.startedAt, item.endedAt))
  const summary = <>
    <span className="lumo-tool-state" aria-hidden="true">{stateIcon(item.status)}</span>
    <span className="lumo-tool-action">{action}</span>{' '}
    <span className="lumo-tool-target">{target}</span>
    {added || removed ? <span className="lumo-tool-diff" aria-label={`新增 ${added} 行，删除 ${removed} 行`}>
      {added ? <b className="lumo-tool-added">+{added}</b> : null}{removed ? <b className="lumo-tool-removed">-{removed}</b> : null}
    </span> : null}
    <span className="lumo-tool-meta">{meta}</span>
  </>
  const label = `${item.title} · ${toolStateLabel(item.status)}`
  return <div className="lumo-native-content lumo-execution-content lumo-tool-row" data-status={item.status}>
    {expandable
      ? <button type="button" className="lumo-tool-summary" aria-label={label} aria-expanded={open} title={label} onClick={() => setOpen(!open)}>{summary}</button>
      : <div className="lumo-tool-summary" title={label}>{summary}</div>}
    {open ? <div className="lumo-tool-detail">
      {item.input ? <div aria-label="工具输入"><CodeBlock code={item.input} {...codeLabels} /></div> : null}
      {item.locations?.map(location => <div key={`${location.path}:${location.line ?? ''}`}><PathLabel path={location.path} />{location.line ? <small>:{location.line}</small> : null}</div>)}
      {item.diffs?.length ? <DiffBlock diffs={item.diffs.map(diff => ({ ...diff, oldText: diff.oldText ?? null }))} labels={{ ...codeLabels.toolbarLabels, copy: '复制差异', copied: '已复制', collapseAria: '收起差异', expandAria: count => `展开 ${count} 行`, collapse: '收起', expand: count => `展开 ${count} 行` }} /> : null}
      {item.output ? <div aria-label="工具输出"><CodeBlock code={item.output} streaming={item.status === 'in_progress' || item.status === 'running'} {...codeLabels} /></div> : null}
      {item.exitCode !== undefined ? <small>退出码 {item.exitCode}</small> : null}
    </div> : null}
  </div>
})

/** 连续多条工具调用收成一个分组：标题给真实计数，条目仍逐条可见、可定位。 */
export const AgentToolGroup = ({ items, indices, focus }: { items: ToolItem[]; indices: number[]; focus?: { index: number; request: number } | undefined }) => {
  const [open, setOpen] = useState(true)
  const group = useRef<HTMLElement>(null)
  const target = focus && indices.includes(focus.index) ? focus : undefined
  const window = useListWindow(items.length, '工具调用', { request: target?.request, index: target ? indices.indexOf(target.index) : -1 })
  useEffect(() => { if (target) setOpen(true) }, [target])
  useEffect(() => {
    if (!open || !target) return
    const element = group.current?.querySelector<HTMLElement>(`[data-activity-index="${target.index}"]`)
    element?.scrollIntoView?.({ block: 'nearest' }); element?.focus({ preventScroll: true })
  }, [open, target])
  const counts = toolStateCounts(items)
  return <section ref={group} className="lumo-tool-group" aria-label={`工具调用 ${items.length} 项`}>
    <button type="button" className="lumo-tool-group-head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="lumo-tool-group-chevron" aria-hidden="true">{open ? '⌄' : '›'}</span>
      <strong>工具调用 {items.length} 项</strong>
      <span className="lumo-tool-group-counts">
        {counts.running ? <span className="lumo-tool-count-running">{counts.running} 项执行中</span> : null}
        {counts.pending ? <span>{counts.pending} 项等待中</span> : null}
        {counts.completed ? <span>{counts.completed} 项完成</span> : null}
        {counts.failed ? <span className="lumo-tool-count-failed">{counts.failed} 项失败</span> : null}
        {counts.cancelled ? <span>{counts.cancelled} 项已停止</span> : null}
        {counts.unknown ? <span>{counts.unknown} 项状态待确认</span> : null}
      </span>
    </button>
    {open ? <div className="lumo-tool-group-body">{window.controls}{items.slice(window.start, window.end).map((item, position) => {
      const index = indices[window.start + position]
      return <div key={item.toolCallId || index} data-activity-index={index} tabIndex={-1} className="lumo-chat-jump-target"><AgentToolResult item={item} reveal={target?.index === index ? target : undefined} /></div>
    })}</div> : null}
  </section>
}

export const AgentPlan = memo(({ entries }: { entries: Extract<TranscriptItem, { kind: 'plan' }>['entries'] }) => <ol className="lumo-execution-plan" aria-label="执行计划">{entries.map((entry, index) => <li key={`${index}:${entry.content}`} data-state={entry.status}><span aria-hidden="true">{entry.status === 'completed' ? '✓' : entry.status === 'in_progress' ? '◉' : '○'}</span><span>{entry.content}</span><small>{status[entry.status] ?? entry.status}</small></li>)}</ol>)
