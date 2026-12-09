import { EngineLogo } from './engine-logo.tsx'
import { clockTime, excerpt, formatDuration, roomStateLabel } from './room-labels.ts'
import type { RoomTurn, RoomView } from '../../../acp-engines/src/role-room-model.ts'
import { resolveToolModelId, toolDefaultModelId, type ToolConfigModelLike } from '../../../acp-engines/src/tool-model-view.ts'

/**
 * 接力/讨论回合的委派概览：主会话把活派给哪些成员、每个人用什么工具和模型、结果一句话。
 * 只显示已经发生的事实（真实工具次数、真实耗时、真实首行结论），不替成员编造结论。
 */
export const RoomDelegation = ({ room, turn, inspect, toolConfig }: { room: RoomView; turn: RoomTurn; inspect?(sessionId: string): void; toolConfig?(engineId: string): ToolConfigModelLike | undefined }) => {
  if (turn.steps.length < 2) return null
  const members = turn.steps.map(step => ({ step, role: room.roles.find(role => role.id === step.roleId) }))
  const completed = turn.steps.filter(step => step.state === 'completed').length
  return <details className="lumo-room-delegation" aria-label="委派智能体" open={turn.state !== 'completed'}>
    <summary><strong>委派智能体</strong><small>{members.length} 位成员 · {completed}/{members.length} 已完成{turn.state !== 'completed' ? ` · ${roomStateLabel(turn.state)}` : ''}</small></summary>
    <div className="lumo-room-delegation-body">
      <div className="lumo-room-delegation-origin"><span className="lumo-room-delegation-dot" aria-hidden="true" /><strong>主会话</strong><small>{clockTime(turn.createdAt)} · {roomStateLabel(turn.state)}</small></div>
      <div className="lumo-room-delegation-cards">
        {members.map(({ step, role }) => {
          const config = toolConfig?.(role?.engineId ?? ''), model = resolveToolModelId(config, room.sessionModels?.[step.roleId]?.currentModelId ?? role?.modelId) ?? toolDefaultModelId(config)
          const summary = excerpt(step.text), duration = formatDuration(step.startedAt, step.endedAt)
          return <article key={step.roleId} className="lumo-room-delegation-card" data-state={step.state}>
            <header><EngineLogo engineId={role?.engineId ?? ''} small /><strong>{role?.name ?? step.roleId}{step.purpose === 'summary' ? ' · 汇总' : ''}</strong>
              <small>{role?.engineId}{model ? ` · ${model}` : ''}</small><span className="lumo-room-delegation-state">{step.state === 'completed' ? '✓ ' : ''}{roomStateLabel(step.state)}</span></header>
            {summary ? <p>{summary}</p> : <p className="lumo-muted">{roomStateLabel(step.state)}{step.state === 'running' ? '…' : ''}</p>}
            <footer>{step.tools?.length ? <small>工具调用 {step.tools.length} 次</small> : null}{duration ? <small>{duration}</small> : null}
              {role?.sessionId && inspect ? <button type="button" onClick={() => inspect(role.sessionId!)}>详情</button> : null}</footer>
          </article>
        })}
      </div>
    </div>
  </details>
}
