import { useState } from 'react'
import { ROLE_TEMPLATES, matchingRoleTemplates, expertDefinition } from '../../../acp-engines/src/role-templates.ts'
import { capabilityLabel, type ProjectCapability } from '../../../acp-engines/src/role-capabilities.ts'
import { ChatButton } from './chat-button.tsx'
import { ProjectCapabilities } from './project-capabilities.tsx'
import './role-responsibilities.css'
import { RoleLibraryControls } from './role-library-controls.tsx'
import { RoleSkillEditor } from './role-skill-editor.tsx'

export interface RoleResponsibilities { instruction: string; capabilities?: ProjectCapability[] | undefined; skills?: string[] }
export function RoleResponsibilitiesEditor({ value, onChange, label, options = [], disabled = false, library, scopePath }: {
  value: RoleResponsibilities; onChange(value: { instruction: string; capabilities: ProjectCapability[]; skills?: string[] }): void; label: string; options?: readonly ProjectCapability[]; disabled?: boolean
  library?: { identity: string; engineId: string; name?: string | undefined; modelId?: string | undefined } | undefined; scopePath?: string | undefined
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
      <ChatButton type="button" aria-label={`${label} 应用模板`} disabled={disabled || applied} onClick={() => onChange({ ...(value.skills ? { skills: value.skills } : {}), instruction: template.instruction, capabilities: [...template.capabilities] })}>应用模板</ChatButton>
      <ChatButton type="button" aria-label={`${label} 应用完整专家定义`} disabled={disabled} onClick={() => onChange({ ...(value.skills ? { skills: value.skills } : {}), instruction: expertDefinition(template), capabilities: [...template.capabilities] })}>应用完整专家定义</ChatButton>
    </div> : null}
    <label>职责 / 专家定义<textarea aria-label={`${label} 职责`} required maxLength={2000} rows={value.instruction.includes('\n') ? 10 : 4} value={value.instruction} disabled={disabled} placeholder="说明专业定位、目标、工作方法、协作边界、交付与验收标准。" onChange={event => onChange({ ...value, instruction: event.target.value, capabilities: value.capabilities ?? [] })} /><small>{value.instruction.length}/2000</small></label>
    <ProjectCapabilities label={`${label} 能力`} value={value.capabilities} options={options} disabled={disabled} onChange={capabilities => onChange({ ...value, capabilities })} />
    <RoleSkillEditor label={label} value={value.skills} disabled={disabled} scopePath={scopePath} onChange={skills => onChange({ ...value, capabilities: value.capabilities ?? [], skills })} />
    {library ? <RoleLibraryControls {...library} label={label} value={value} disabled={disabled} onApply={value => onChange({ ...value, capabilities: value.capabilities ?? [] })} /> : null}
    <small className="lumo-role-responsibility-hint">模板可填入简短职责或完整专家定义，应用后可继续编辑。</small>
  </div>
}
