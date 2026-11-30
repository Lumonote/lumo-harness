import { useState } from 'react'
import { ROLE_TEMPLATES, matchingRoleTemplates } from '../../../acp-engines/src/role-templates.ts'
import { capabilityLabel, type ProjectCapability } from '../../../acp-engines/src/role-capabilities.ts'
import { ChatButton } from './chat-button.tsx'
import { ProjectCapabilities } from './project-capabilities.tsx'
import './role-responsibilities.css'

export interface RoleResponsibilities { instruction: string; capabilities?: ProjectCapability[] | undefined }
export function RoleResponsibilitiesEditor({ value, onChange, label, options = [], disabled = false }: {
  value: RoleResponsibilities; onChange(value: { instruction: string; capabilities: ProjectCapability[] }): void; label: string; options?: readonly ProjectCapability[]; disabled?: boolean
}) {
  const [selected, setSelected] = useState(''), template = ROLE_TEMPLATES.find(item => item.id === selected)
  const recommended = matchingRoleTemplates(value.capabilities).slice(0, 3)
  const applied = template?.instruction === value.instruction && JSON.stringify(template.capabilities) === JSON.stringify(value.capabilities)
  return <div className="lumo-role-responsibilities">
    <label>职责模板<select aria-label={`${label} 职责模板`} value={selected} disabled={disabled} onChange={event => setSelected(event.target.value)}><option value="">选择模板或自定义职责</option>
      {ROLE_TEMPLATES.map(item => <option key={item.id} value={item.id}>{item.name}{recommended.includes(item) ? ' · 匹配当前能力' : ''}</option>)}
    </select></label>
    {template ? <div className="lumo-role-template-preview"><small>{template.capabilities.map(capabilityLabel).join(' · ')}{applied ? ' · 已应用，可继续编辑' : ''}</small>
      {!applied ? <p>{template.instruction}</p> : null}
      <ChatButton type="button" aria-label={`${label} 应用模板`} disabled={disabled || applied} onClick={() => onChange({ instruction: template.instruction, capabilities: [...template.capabilities] })}>应用模板</ChatButton>
    </div> : null}
    <label>职责<textarea aria-label={`${label} 职责`} required maxLength={2000} rows={4} value={value.instruction} disabled={disabled} placeholder="明确目标、关键做法和完成证据，几句话即可。" onChange={event => onChange({ instruction: event.target.value, capabilities: value.capabilities ?? [] })} /></label>
    <ProjectCapabilities label={`${label} 能力`} value={value.capabilities} options={options} disabled={disabled} onChange={capabilities => onChange({ instruction: value.instruction, capabilities })} />
    <small className="lumo-role-responsibility-hint">选择模板会填入职责和能力；应用后可修改，并随角色保存。</small>
  </div>
}
