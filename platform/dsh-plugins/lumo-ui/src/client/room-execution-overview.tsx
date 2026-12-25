import type { RoomView } from '../../../acp-engines/src/role-room-model.ts'
import { resolveToolModelId, toolDefaultModelId, type ToolConfigModelLike } from '../../../acp-engines/src/tool-model-view.ts'
import type { AskView } from './acp-session-state.ts'
import { EngineLogo } from './engine-logo.tsx'
import { roomStateLabel } from './room-labels.ts'
import { summarizeToolTitle } from './tool-title.ts'
import { roomActivityId, toolState, toolStateLabel } from './tool-status.ts'
import './room-execution-overview.css'

/** Current turn only. Live model labels are explicitly current session values,
 * never retrospective claims about which model produced an old reply. */
export function RoomExecutionOverview({ room, asks, toolConfig, locate, permissions }: {
  room: RoomView; asks: AskView[]; toolConfig(engine: string): ToolConfigModelLike | undefined
  locate(id: string): void; permissions(): void
}) {
  const turn = room.turns.at(-1)
  if (!turn || turn.steps.length < 2 || (turn.state === 'completed' && !asks.length)) return null
  const running = turn.steps.filter(step => step.state === 'running').length
  const failed = turn.steps.filter(step => step.state === 'failed').length
  return <section className="lumo-room-execution" aria-label="多工具执行概览">
    <details>
      <summary>
        <strong>{turn.state === 'running' ? '本轮协作' : '最近一轮协作'}</strong>
        <span>{running ? `${running} 位执行中` : roomStateLabel(turn.state)}{failed ? ` · ${failed} 位失败` : ''}</span>
      </summary>
      <div className="lumo-room-execution-members">{turn.steps.map(step => {
        const role = room.roles.find(member => member.id === step.roleId)
        const engine = role?.engineId ?? '', config = toolConfig(engine)
        const model = resolveToolModelId(config, room.sessionModels?.[step.roleId]?.currentModelId ?? role?.modelId) ?? toolDefaultModelId(config)
        const tools = step.tools ?? []
        const tool = tools.find(item => toolState(item.status) === 'running') ?? tools.find(item => toolState(item.status) === 'pending') ?? [...tools].reverse().find(item => toolState(item.status) === 'failed') ?? tools.at(-1)
        const pending = role?.sessionId ? asks.filter(ask => ask.source.session_ref === role.sessionId).length : 0
        const title = tool ? summarizeToolTitle(tool.title, tool.kind) : undefined
        return <button type="button" key={step.roleId} className="lumo-room-execution-member" data-state={pending ? 'pending' : step.state}
          aria-label={`${role?.name ?? step.roleId} · ${pending ? '等待确认' : roomStateLabel(step.state)} · ${pending ? '查看权限请求' : '定位执行记录'}`}
          onClick={() => pending ? permissions() : locate(roomActivityId(turn.id, step.roleId, tool?.id))}>
          <span className="lumo-engine-heading"><EngineLogo engineId={engine} small /><strong>{role?.name ?? step.roleId}</strong><small>{pending ? '等待确认' : roomStateLabel(step.state)}</small></span>
          <span className="lumo-room-execution-model" title={`当前会话：${engine}${model ? ` · ${model}` : ''}`}>{engine}{model ? ` · ${model}` : ''}</span>
          <span className="lumo-room-execution-task" title={tool?.title ?? step.error}>{pending ? `${pending} 项操作需要确认` : title ? `${title.action} ${title.target} · ${toolStateLabel(tool!.status)}` : step.error || (step.purpose === 'summary' ? '汇总成员结论' : roomStateLabel(step.state))}</span>
        </button>
      })}</div>
    </details>
    {asks.length ? <button type="button" onClick={permissions}>{asks.length} 项待确认</button> : null}
  </section>
}
