import { useRef, useState } from 'react'
import type { RoomRole } from '../../../acp-engines/src/role-room-model.ts'
import type { EngineProbeView } from './acp-session-panel.tsx'
import { EngineModelPicker } from './engine-model-picker.tsx'
import { ChatButton } from './chat-button.tsx'

export type RoleEngineConfig = { roleId: string; engineId: string; modelId?: string }
export function RoomEngineSettings({ role, identity, cwd, engines, disabled, save }: {
  role: RoomRole; identity: string; cwd: string; engines: EngineProbeView[]; disabled: boolean; save(config: RoleEngineConfig): Promise<boolean>
}) {
  const [engineId, setEngine] = useState(role.engineId), [modelId, setModel] = useState(role.modelId ?? '')
  const [pending, setPending] = useState(false), [error, setError] = useState(''), writing = useRef(false)
  const changed = engineId !== role.engineId || modelId !== (role.modelId ?? '')
  const submit = async () => {
    if (writing.current || disabled) return
    writing.current = true; setPending(true); setError('')
    try { await save({ roleId: role.id, engineId, ...(modelId ? { modelId } : {}) }) }
    catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { writing.current = false; setPending(false) }
  }
  return <details className="lumo-room-engine-settings"><summary>切换工具与模型</summary>
    <label>执行工具<select aria-label={`${role.name} 执行工具`} disabled={disabled || pending} value={engineId} onChange={event => { setEngine(event.target.value); setModel('') }}>
      {!engines.some(engine => engine.id === engineId) ? <option value={engineId}>{engineId}（未检测到）</option> : null}
      {engines.map(engine => <option key={engine.id} value={engine.id} disabled={!engine.available}>{engine.label}{engine.available ? '' : '（未就绪）'}</option>)}
    </select></label>
    <EngineModelPicker key={engineId} identity={identity} engineId={engineId} available={engines.some(engine => engine.id === engineId && engine.available)} cwd={cwd} setCwd={() => {}} hideWorkspace label={`${role.name} 新模型`} modelId={modelId} setModelId={setModel} disabled={disabled || pending} />
    <small>保存后下次发言使用新配置，成员原会话仍可在对话历史中查看。</small>
    <ChatButton type="button" disabled={disabled || pending || !changed || !engines.some(engine => engine.id === engineId && engine.available)} onClick={() => void submit()}>保存工具与模型</ChatButton>
    {error ? <p role="alert">{error}</p> : null}
  </details>
}
