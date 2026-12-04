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
  const [pending, setPending] = useState(false), [error, setError] = useState(''), [open, setOpen] = useState(false), writing = useRef(false)
  const changed = engineId !== role.engineId || modelId !== (role.modelId ?? '')
  const submit = async () => {
    if (writing.current || disabled) return
    writing.current = true; setPending(true); setError('')
    try { await save({ roleId: role.id, engineId, ...(modelId ? { modelId } : {}) }) }
    catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { writing.current = false; setPending(false) }
  }
  return <details className="lumo-room-engine-settings" onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open) }}><summary>切换模型</summary>
    <p>当前执行工具：{engines.find(engine => engine.id === engineId)?.label ?? engineId}</p>
    {open ? <EngineModelPicker key={engineId} identity={identity} engineId={engineId} available={engines.some(engine => engine.id === engineId && engine.available)} configModel={engines.find(engine => engine.id === engineId)?.configModel} cwd={cwd} setCwd={() => {}} hideWorkspace autoLoad label={`${role.name} 新模型`} modelId={modelId} setModelId={setModel} disabled={disabled || pending} /> : null}
    <details><summary>更换执行工具</summary><label>执行工具<select aria-label={`${role.name} 执行工具`} disabled={disabled || pending} value={engineId} onChange={event => { setEngine(event.target.value); setModel('') }}>
      {!engines.some(engine => engine.id === engineId && engine.available) ? <option value={engineId} disabled>{engineId}（当前工具未就绪）</option> : null}
      {engines.filter(engine => engine.available).map(engine => <option key={engine.id} value={engine.id}>{engine.label}</option>)}
    </select></label><small>这里只列出本机可用的执行工具，模型列表将从选中的工具重新读取。</small></details>
    <small>保存后下次发言使用新配置，成员原会话仍可在对话历史中查看。</small>
    <ChatButton type="button" disabled={disabled || pending || !changed || !engines.some(engine => engine.id === engineId && engine.available)} onClick={() => void submit()}>{engineId === role.engineId ? '保存模型' : '保存工具与模型'}</ChatButton>
    {error ? <p role="alert">{error}</p> : null}
  </details>
}
