import { useEffect, useRef, useState } from 'react'
import type { AgentProfile } from '../../../acp-engines/src/agent-directory.ts'
import type { RoleResponsibilities } from './role-responsibilities.tsx'
import { acpCall, scopeKey, type SessionIdentity } from './acp-session-state.ts'
import { ChatButton } from './chat-button.tsx'

export function RoleLibraryControls({ identity, label, value, engineId, modelId, name, disabled, onApply }: {
  identity: string; label: string; value: RoleResponsibilities; engineId: string; modelId?: string | undefined; name?: string | undefined; disabled: boolean
  onApply(value: RoleResponsibilities): void
}) {
  const [agents, setAgents] = useState<AgentProfile[]>([]), [selected, setSelected] = useState(''), [loaded, setLoaded] = useState(false)
  const [title, setTitle] = useState(name ?? ''), [visibility, setVisibility] = useState<'personal' | 'shared'>('personal')
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false)
  const [owner, setOwner] = useState(''), writing = useRef(false)
  const previousName = useRef(name)
  useEffect(() => {
    const previous = previousName.current
    setTitle(current => current === (previous ?? '') ? name ?? '' : current)
    previousName.current = name
  }, [name])
  const template = agents.find(agent => agent.id === selected)
  const verify = (scope: SessionIdentity) => { if (scopeKey(scope) !== identity) throw new Error('身份已变化，请刷新角色配置') }
  const load = async () => {
    if (writing.current) return
    writing.current = true; setBusy(true); setError('')
    try {
      const result = await acpCall<{ agents: AgentProfile[]; identity: SessionIdentity }>('/lumo/api/acp/agents')
      verify(result.identity); setOwner(result.identity.userId); setAgents(result.agents); setLoaded(true)
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { writing.current = false; setBusy(false) }
  }
  const save = async (update: boolean) => {
    if (disabled || writing.current) return
    writing.current = true; setBusy(true); setError(''); setNotice('')
    try {
      if (!title.trim() || !value.instruction.trim() || !engineId) throw new Error('请填写角色库名称、专家职责并选择工具')
      const result = await acpCall<{ agent: AgentProfile; identity: SessionIdentity }>('/lumo/api/acp/agents', {
        method: 'POST', body: JSON.stringify({ id: update ? template!.id : crypto.randomUUID(), name: title.trim(), engineId, modelId,
          instruction: value.instruction, capabilities: value.capabilities, skills: value.skills, visibility }),
      })
      verify(result.identity); setOwner(result.identity.userId)
      setAgents(previous => [...previous.filter(agent => agent.id !== result.agent.id), result.agent]); setSelected(result.agent.id)
      setNotice(update ? '角色库定义已更新' : `已保存为${visibility === 'shared' ? '通用' : '个人'}角色，可在下次组群时复用`)
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { writing.current = false; setBusy(false) }
  }
  return <details className="lumo-role-library" onToggle={event => { if (event.currentTarget.open && !loaded) void load() }}>
    <summary>角色库 · 保存与复用</summary>
    <label>已保存的角色<select aria-label={`${label} 角色库`} disabled={disabled || busy} value={selected} onChange={event => {
      setSelected(event.target.value); setNotice('')
      const agent = agents.find(agent => agent.id === event.target.value)
      if (agent) { setTitle(agent.name); setVisibility(agent.visibility ?? 'personal') }
    }}><option value="">选择通用或个人角色</option>{agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name} · {agent.visibility === 'shared' ? '通用' : '个人'}</option>)}</select></label>
    {template ? <div className="lumo-role-template-preview"><p>{template.instruction}</p><small>Skill：{template.skills?.join('、') || '未引用'}</small>
      <ChatButton type="button" disabled={disabled || busy} onClick={() => { onApply({ instruction: template.instruction, capabilities: [...(template.capabilities ?? [])], skills: [...(template.skills ?? [])] }); setNotice('已载入职责、能力与 Skill，可继续编辑') }}>复用选中角色</ChatButton></div> : null}
    <label>角色库名称<input aria-label={`${label} 角色库名称`} maxLength={60} value={title} disabled={disabled || busy} onChange={event => setTitle(event.target.value)} /></label>
    <label>保存范围<select aria-label={`${label} 保存范围`} value={visibility} disabled={disabled || busy} onChange={event => setVisibility(event.target.value as 'personal' | 'shared')}><option value="personal">个人角色 · 自己跨项目复用</option><option value="shared">通用角色 · 当前组织内复用</option></select></label>
    <div className="lumo-role-library-actions"><ChatButton type="button" disabled={disabled || busy} onClick={() => void save(false)}>保存为新角色</ChatButton>
      {template?.userId === owner ? <ChatButton type="button" disabled={disabled || busy} onClick={() => void save(true)}>更新选中角色</ChatButton> : null}
      <ChatButton type="button" variant="ghost" disabled={disabled || busy} onClick={() => void load()}>刷新角色库</ChatButton></div>
    {error ? <p role="alert">{error}</p> : null}{notice ? <p role="status">{notice}</p> : null}
  </details>
}
