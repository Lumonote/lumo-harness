import { useRef, useState } from 'react'
import type { RoomView } from '../../../acp-engines/src/role-room-model.ts'
import { capabilityList } from '../../../acp-engines/src/role-capabilities.ts'
import { ChatButton } from './chat-button.tsx'
import { useConversationDraft, writeDraft } from './conversation-drafts.ts'
import { RoleResponsibilitiesEditor } from './role-responsibilities.tsx'
import type { WorkflowAction } from './project-workflow-panel.tsx'
import { scopeKey } from './acp-session-state.ts'

export function RoomRoleEditor({ room, busy, action }: { room: RoomView; busy: boolean; action: WorkflowAction }) {
  const initial = room.roles.map(role => ({ id: role.id, instruction: role.instruction, capabilities: role.capabilities ?? [], ...(role.skills ? { skills: role.skills } : {}) }))
  const key = JSON.stringify([room.realm, room.userId, room.projectId, room.id, 'role-settings', initial])
  const [roles, setRoles, draftError] = useConversationDraft(key, 'roles', initial)
  const [error, setError] = useState(''), [pending, setPending] = useState(false), [saved, setSaved] = useState(false), writing = useRef(false)
  const disabled = busy || room.busy || pending
  const save = async () => {
    if (disabled || writing.current) return
    writing.current = true; setPending(true); setError(''); setSaved(false)
    try {
      const valid = roles.map(role => {
        if (!role.instruction.trim() || role.instruction.length > 2000) throw new Error('角色职责不能为空，最多 2000 字符')
        return { ...role, instruction: role.instruction.trim(), capabilities: capabilityList(role.capabilities) }
      })
      const ok = await action({ action: 'roles', roles: valid })
      setSaved(ok); if (ok) writeDraft(key, 'roles', undefined)
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { writing.current = false; setPending(false) }
  }
  return <details className="lumo-workflow-section lumo-room-role-editor"><summary>角色职责与能力</summary>
    <p className="lumo-workflow-hint">职责用于后续对话，能力用于任务分配。保存后重新匹配待确认计划；通讯录中的 Agent 独立保存。</p>
    {roles.map(role => <section key={role.id} aria-label={`${room.roles.find(item => item.id === role.id)?.name ?? role.id} 角色配置`}>
      <h4>{room.roles.find(item => item.id === role.id)?.name ?? role.id}</h4>
      <RoleResponsibilitiesEditor label={room.roles.find(item => item.id === role.id)?.name ?? role.id} value={role} scopePath={`/lumo/api/acp/rooms/${room.id}`}
        library={{ identity: scopeKey({ realm: room.realm, userId: room.userId, ...(room.projectId ? { projectId: room.projectId } : {}) }), engineId: room.roles.find(item => item.id === role.id)!.engineId, name: room.roles.find(item => item.id === role.id)!.name, modelId: room.roles.find(item => item.id === role.id)!.modelId }}
        options={roles.flatMap(item => item.capabilities)} disabled={disabled} onChange={patch => { setRoles(previous => previous.map(item => item.id === role.id ? { ...item, ...patch } : item)); setSaved(false) }} />
    </section>)}
    {error || draftError ? <p role="alert">{error || draftError}</p> : null}
    <ChatButton type="button" disabled={disabled} onClick={() => void save()}>保存角色职责与能力</ChatButton>{saved ? <small role="status">角色职责与能力已保存</small> : null}
  </details>
}
