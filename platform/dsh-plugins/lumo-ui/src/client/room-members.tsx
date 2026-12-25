import type { RoomView } from '../../../acp-engines/src/role-room-model.ts'
import { capabilityLabel } from '../../../acp-engines/src/role-capabilities.ts'
import { resolveToolModelId, toolDefaultModelId, toolModelSource } from '../../../acp-engines/src/tool-model-view.ts'
import type { EngineProbeView } from './acp-session-panel.tsx'
import { scopeKey } from './acp-session-state.ts'
import { AgentModelSelect } from './agent-model-select.tsx'
import { ChatButton } from './chat-button.tsx'
import { EngineLogo } from './engine-logo.tsx'
import type { WorkflowAction } from './project-workflow-panel.tsx'
import { RoomEngineSettings, type RoleEngineConfig } from './room-engine-settings.tsx'
import { roomStateLabel } from './room-labels.ts'
import { RoomRoleEditor } from './room-role-editor.tsx'
import './room-members.css'

export interface MemberControls {
  connectRole?: ((roleId: string) => Promise<boolean>) | undefined
  setModel?: ((roleId: string, modelId: string) => Promise<boolean>) | undefined
  configureRole?: ((config: RoleEngineConfig) => Promise<boolean>) | undefined
  reorder?: ((value: { order: string[]; coordinatorId: string }) => Promise<boolean>) | undefined
}

export function RoomMembers({ room, engines, busy, sending, workflowAction, configureRole, connectRole, setModel, reorder, inspect, mention, review }: MemberControls & {
  room: RoomView; engines: EngineProbeView[]; busy: boolean; sending: boolean; workflowAction: WorkflowAction | undefined
  inspect(id: string): void; mention(id: string): void; review: ((id: string) => void) | undefined
}) {
  const locked = busy || room.busy
  const order = room.roles.map(role => role.id)
  const move = (index: number, delta: number) => {
    const target = index + delta
    if (target < 0 || target >= order.length) return
    const next = [...order]; [next[index], next[target]] = [next[target]!, next[index]!]
    void reorder?.({ order: next, coordinatorId: room.coordinatorId })
  }
  return <>
    <p className="lumo-members-hint">接力按发言顺序进行，讨论由主导成员汇总。</p>
    <div className="lumo-room-members">{room.roles.map((role, index) => {
      const lead = role.id === room.coordinatorId
      const engine = engines.find(item => item.id === role.engineId)
      const state = room.sessionStates[role.id]
      const config = engine?.configModel, tool = toolDefaultModelId(config)
      const models = room.sessionModels?.[role.id]
      const current = resolveToolModelId(config, models?.currentModelId)
      const pinned = resolveToolModelId(config, role.modelId)
      return <article key={role.id} aria-label={role.name}>
        <header>
          <EngineLogo engineId={role.engineId} small />
          <div><strong>{role.name}{lead ? <span>主导</span> : null}</strong>
            <small>{engine?.label ?? role.engineId} · {roomStateLabel(state)}</small>
          </div>
          <ChatButton type="button" variant="ghost" aria-label={`提及 ${role.name}`} title={`@ ${role.name}`} disabled={locked || sending} onClick={() => mention(role.id)}>@</ChatButton>
        </header>
        <details className="lumo-role-definition-preview">
          <summary>查看职责与专家定义</summary>
          {role.capabilities?.length ? <p>能力 · {role.capabilities.map(capabilityLabel).join(' · ')}</p> : null}
          {role.skills?.length ? <p>技能 · {role.skills.join('、')}</p> : null}
          <p>{role.instruction}</p>
        </details>
        <div className="lumo-member-models">
          {current ? <div><span>会话模型</span><b>{current}</b></div> : null}
          {pinned ? <div><span>已固定</span><b>{pinned === current && pinned !== role.modelId ? role.modelId : pinned}</b></div> : null}
          {config ? <details>
            <summary><span>工具默认</span><b>{tool}</b></summary>
            <p>{toolModelSource(config)}</p>
          </details> : null}
          {!current && !pinned && !config ? <small>连接后读取工具默认模型</small> : null}
          {current && pinned && current !== pinned ? <small>会话模型与成员固定的模型不同。</small> : null}
        </div>
        {models?.availableModels.length ? <AgentModelSelect compact models={models} value={role.modelId}
          disabled={locked || !setModel} label={`${role.name} 模型`} onChange={id => void setModel?.(role.id, id)} /> : null}
        {configureRole ? <RoomEngineSettings key={`${role.id}:${role.engineId}:${role.modelId ?? ''}`} role={role} identity={scopeKey({ realm: room.realm, userId: room.userId, ...(room.projectId ? { projectId: room.projectId } : {}) })}
          cwd={room.cwd} engines={engines} disabled={locked} save={configureRole} /> : null}
        <div className="lumo-dock-member-actions">
          {role.sessionId && state !== 'missing' ? <ChatButton type="button" onClick={() => inspect(role.sessionId!)}>查看成员会话</ChatButton>
            : connectRole ? <ChatButton type="button" disabled={locked} onClick={() => void connectRole(role.id)}>连接工具与模型</ChatButton> : null}
          {role.sessionId && review ? <ChatButton type="button" onClick={() => review(role.sessionId!)}>审阅成员代码</ChatButton> : null}
        </div>
        {reorder ? <div className="lumo-room-member-order" role="group" aria-label={`${role.name} 发言顺序`}>
          <span>发言顺序 {index + 1}</span>
          {lead ? null : <ChatButton type="button" variant="ghost" disabled={locked} onClick={() => void reorder({ order, coordinatorId: role.id })}>设为主导</ChatButton>}
          <ChatButton type="button" variant="ghost" aria-label={`${role.name} 上移`} title="上移（更早回答）" disabled={locked || index === 0} onClick={() => move(index, -1)}>↑</ChatButton>
          <ChatButton type="button" variant="ghost" aria-label={`${role.name} 下移`} title="下移（更晚回答）" disabled={locked || index === order.length - 1} onClick={() => move(index, 1)}>↓</ChatButton>
        </div> : null}
      </article>
    })}</div>
    {workflowAction ? <RoomRoleEditor room={room} busy={busy} action={workflowAction} /> : null}
  </>
}
