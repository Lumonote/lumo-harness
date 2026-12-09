import type { RoomTool } from '../../../acp-engines/src/room-tools.ts'
import { formatDuration } from './room-labels.ts'
import { summarizeToolTitle } from './tool-title.ts'

const stateIcon = (status: string) => (status === 'completed' ? '✓' : status === 'failed' ? '✕' : status === 'cancelled' ? '⊘' : '◌')
const stateText = (status: string) => (status === 'completed' ? '已完成' : status === 'failed' ? '失败' : status === 'cancelled' ? '已停止' : status === 'pending' ? '等待中' : status === 'in_progress' || status === 'running' ? '执行中' : '状态待确认')
const relative = (path: string, cwd: string) => (cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path)

/** 优先用引擎给的动作类型；没有类型时按标题里的真实动词归类，认不出就写「工具」。 */
export const toolAction = (tool: RoomTool): string => summarizeToolTitle(tool.title, tool.kind).action

/** 一行一条工具调用：状态 · 动作 · 路径 · 增删行数 · 结果或耗时。 */
export const RoomToolRows = ({ tools, cwd }: { tools: readonly RoomTool[]; cwd: string }) => {
  if (!tools.length) return null
  const completed = tools.filter(tool => tool.status === 'completed').length
  const failed = tools.filter(tool => tool.status === 'failed').length
  const running = tools.filter(tool => tool.status === 'in_progress' || tool.status === 'running').length
  const pending = tools.filter(tool => tool.status === 'pending').length
  const cancelled = tools.filter(tool => tool.status === 'cancelled').length
  const unknown = tools.length - completed - failed - running - pending - cancelled
  return <details className="lumo-room-tool-group" aria-label="工具调用概览" open={tools.length <= 3 || failed + running + pending + unknown > 0}>
  <summary><strong>{tools.length} 项工具调用</strong><span className="lumo-room-tool-counts">
    {completed ? <span>{completed} 已完成</span> : null}{running ? <span data-status="running">{running} 执行中</span> : null}
    {failed ? <span data-status="failed">{failed} 失败</span> : null}{cancelled ? <span>{cancelled} 已停止</span> : null}
    {pending ? <span>{pending} 等待中</span> : null}{unknown ? <span>{unknown} 状态待确认</span> : null}
  </span></summary>
  <ul className="lumo-room-tools" aria-label="工具调用">
  {tools.map(tool => {
    const duration = formatDuration(tool.startedAt, tool.endedAt)
    const meta = tool.result ?? (tool.exitCode !== undefined && tool.exitCode !== 0 ? `退出码 ${tool.exitCode}` : duration)
    const { action, target } = summarizeToolTitle(tool.title, tool.kind)
    return <li key={tool.id} className="lumo-room-tool" data-status={tool.status} title={`${tool.title} · ${stateText(tool.status)}`}>
      <span className="lumo-room-tool-state" aria-hidden="true">{stateIcon(tool.status)}</span>
      <span className="lumo-room-tool-action">{action}</span>
      <span className="lumo-room-tool-subject">{tool.path ? relative(tool.path, cwd) : target}</span>
      {tool.added || tool.removed ? <span className="lumo-room-tool-diff" aria-label={`新增 ${tool.added ?? 0} 行，删除 ${tool.removed ?? 0} 行`}>
        {tool.added ? <b className="lumo-room-tool-added">+{tool.added}</b> : null}{tool.removed ? <b className="lumo-room-tool-removed">-{tool.removed}</b> : null}
      </span> : null}
      <span className="lumo-room-tool-meta">{meta}</span>
    </li>
  })}
  </ul>
  </details>
}
