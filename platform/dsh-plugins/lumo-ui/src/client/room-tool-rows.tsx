import type { RoomTool } from '../../../acp-engines/src/room-tools.ts'
import { formatDuration } from './room-labels.ts'

const kindLabels: Record<string, string> = { read: '读取', edit: '编辑', delete: '删除', move: '移动', search: '搜索', execute: '运行', think: '思考', fetch: '获取', switch_mode: '切换模式', other: '工具' }
/** 优先用引擎给的动作类型；没有类型时按标题里的真实动词归类，认不出就写「工具」。 */
export const toolAction = (tool: RoomTool): string => {
  const kind = tool.kind?.toLowerCase()
  if (kind && kindLabels[kind]) return kindLabels[kind]!
  const title = tool.title
  if (/读取|read|view|open/iu.test(title)) return '读取'
  if (/编辑|修改|写入|补丁|edit|write|patch|replace/iu.test(title)) return '编辑'
  if (/运行|执行|命令|run|exec|bash|shell|test/iu.test(title)) return '运行'
  if (/搜索|查找|search|grep|glob|find/iu.test(title)) return '搜索'
  return '工具'
}
const stateIcon = (status: string) => (status === 'completed' ? '✓' : status === 'failed' ? '✕' : status === 'cancelled' ? '⊘' : '◌')
const stateText = (status: string) => (status === 'completed' ? '已完成' : status === 'failed' ? '失败' : status === 'cancelled' ? '已停止' : '执行中')
const relative = (path: string, cwd: string) => (cwd && path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path)

/** 一行一条工具调用：状态 · 动作 · 路径 · 增删行数 · 结果或耗时。 */
export const RoomToolRows = ({ tools, cwd }: { tools: readonly RoomTool[]; cwd: string }) => <ul className="lumo-room-tools" aria-label="工具调用">
  {tools.map(tool => {
    const duration = formatDuration(tool.startedAt, tool.endedAt)
    const meta = tool.result ?? (tool.exitCode !== undefined && tool.exitCode !== 0 ? `退出码 ${tool.exitCode}` : duration)
    return <li key={tool.id} className="lumo-room-tool" data-status={tool.status} title={`${tool.title} · ${stateText(tool.status)}`}>
      <span className="lumo-room-tool-state" aria-hidden="true">{stateIcon(tool.status)}</span>
      <span className="lumo-room-tool-action">{toolAction(tool)}</span>
      <span className="lumo-room-tool-subject">{tool.path ? relative(tool.path, cwd) : tool.title}</span>
      {tool.added || tool.removed ? <span className="lumo-room-tool-diff" aria-label={`新增 ${tool.added ?? 0} 行，删除 ${tool.removed ?? 0} 行`}>
        {tool.added ? <b className="lumo-room-tool-added">+{tool.added}</b> : null}{tool.removed ? <b className="lumo-room-tool-removed">-{tool.removed}</b> : null}
      </span> : null}
      <span className="lumo-room-tool-meta">{meta}</span>
    </li>
  })}
</ul>
