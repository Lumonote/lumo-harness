import type { RoomTool } from '../../../acp-engines/src/room-tools.ts'
import { formatDuration } from './room-labels.ts'
import { summarizeToolTitle } from './tool-title.ts'
import { toolStateCounts, toolStateLabel } from './tool-status.ts'
import { ActivityIcon, DownIcon, EditIcon, SearchIcon } from './chat-icons.tsx'
import { useListWindow } from './list-window.tsx'

const stateIcon = (status: string) => (status === 'completed' ? '✓' : status === 'failed' ? '✕' : status === 'cancelled' ? '⊘' : '◌')
const relative = (path: string, cwd: string) => (cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path)

/** 优先用引擎给的动作类型；没有类型时按标题里的真实动词归类，认不出就写「工具」。 */
export const toolAction = (tool: RoomTool): string => summarizeToolTitle(tool.title, tool.kind).action

/** 一行一条工具调用：状态 · 动作 · 路径 · 增删行数 · 结果或耗时。 */
export const RoomToolRows = ({ tools, cwd, inspect, activityId, jump }: { tools: readonly RoomTool[]; cwd: string; inspect?: ((toolId: string) => void) | undefined; activityId?(toolId: string): string; jump?: string }) => {
  const page = useListWindow(tools.length, '成员工具调用', {
    request: jump, index: jump && activityId ? tools.findIndex(tool => activityId(tool.id) === jump) : -1,
  })
  if (!tools.length) return null
  const { completed, failed, running, pending, cancelled, unknown } = toolStateCounts(tools)
  const action = toolAction(tools[0]!)
  const uniform = tools.every(tool => toolAction(tool) === action)
  const verb = uniform && action !== '工具' ? action : ''
  const Icon = verb === '编辑' ? EditIcon : verb === '搜索' || verb === '读取' ? SearchIcon : ActivityIcon
  const first = tools[0]!
  const target = first.path ? relative(first.path, cwd) : summarizeToolTitle(first.title, first.kind).target
  const label = () => {
    if (running === tools.length && verb === '运行') return `正在执行 ${running} 条命令`
    if (completed !== tools.length) return `${tools.length} 项工具调用`
    if (!verb) return `已完成 ${completed} 项工具调用`
    if (tools.length === 1) return `已${verb} ${target}`
    return verb === '运行' ? `已执行 ${completed} 条命令` : `已${verb} ${completed} 次`
  }
  const summary = label()
  return <details className="lumo-room-tool-group" aria-label="工具调用概览" open={failed + pending + unknown > 0}>
  <summary><Icon size={15} /><strong title={summary}>{summary}</strong><span className="lumo-room-tool-counts">
    {completed && completed !== tools.length ? <span>{completed} 已完成</span> : null}{running && (running !== tools.length || verb !== '运行') ? <span data-status="running">{running} 执行中</span> : null}
    {failed ? <span data-status="failed">{failed} 失败</span> : null}{cancelled ? <span>{cancelled} 已停止</span> : null}
    {pending ? <span>{pending} 等待中</span> : null}{unknown ? <span>{unknown} 状态待确认</span> : null}
  </span><DownIcon size={13} /></summary>
  {page.controls}
  <ul className="lumo-room-tools" aria-label="工具调用">
  {tools.slice(page.start, page.end).map(tool => {
    const duration = formatDuration(tool.startedAt, tool.endedAt)
    const meta = tool.result ?? (tool.exitCode !== undefined && tool.exitCode !== 0 ? `退出码 ${tool.exitCode}` : duration)
    const { action, target } = summarizeToolTitle(tool.title, tool.kind)
    return <li key={tool.id} className="lumo-room-tool" data-status={tool.status} data-activity-id={activityId?.(tool.id)} tabIndex={-1} title={`${tool.title} · ${toolStateLabel(tool.status)}`}>
      <span className="lumo-room-tool-state" aria-hidden="true">{stateIcon(tool.status)}</span>
      <span className="lumo-room-tool-action">{action}</span>
      {inspect ? <button type="button" className="lumo-room-tool-subject lumo-room-tool-link" aria-label={`查看工具详情：${tool.title} · ${toolStateLabel(tool.status)}`} onClick={() => inspect(tool.id)}>{tool.path ? relative(tool.path, cwd) : target}</button> : <span className="lumo-room-tool-subject">{tool.path ? relative(tool.path, cwd) : target}</span>}
      {tool.added || tool.removed ? <span className="lumo-room-tool-diff" aria-label={`新增 ${tool.added ?? 0} 行，删除 ${tool.removed ?? 0} 行`}>
        {tool.added ? <b className="lumo-room-tool-added">+{tool.added}</b> : null}{tool.removed ? <b className="lumo-room-tool-removed">-{tool.removed}</b> : null}
      </span> : null}
      <span className="lumo-room-tool-meta">{meta}</span>
    </li>
  })}
  </ul>
  </details>
}
