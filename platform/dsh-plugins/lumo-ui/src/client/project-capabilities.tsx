import { useId, useState } from 'react'
import { CAPABILITY_LIMITS, capabilityLabel, capabilityList, capabilityName, capabilityOptions, type ProjectCapability } from '../../../acp-engines/src/role-capabilities.ts'
import { ChatButton } from './chat-button.tsx'
import './role-responsibilities.css'

export function ProjectCapabilities({ value = [], options = [], onChange, label, disabled = false }: {
  value?: ProjectCapability[] | undefined; options?: readonly ProjectCapability[]; onChange(value: ProjectCapability[]): void; label: string; disabled?: boolean
}) {
  const [name, setName] = useState(''), [added, setAdded] = useState<ProjectCapability[]>([]), [error, setError] = useState(''), errorId = useId()
  const add = () => {
    if (disabled) return
    try {
      const capability = capabilityName(name), next = capabilityList([...value, capability])
      onChange(next); setAdded(previous => [...new Set([...previous, capability])]); setName(''); setError('')
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
  }
  return <fieldset className="lumo-project-capabilities" disabled={disabled}><legend>{label}</legend>
    {capabilityOptions(options, value, added).map(capability => <label key={capability}><input type="checkbox" aria-label={`${label}：${capabilityLabel(capability)}`} checked={value.includes(capability)} disabled={disabled || value.length >= CAPABILITY_LIMITS.count && !value.includes(capability)} onChange={event => { setAdded(previous => [...new Set([...previous, capability])]); onChange(event.target.checked ? [...value, capability] : value.filter(c => c !== capability)); setError('') }} />{capabilityLabel(capability)}</label>)}
    <div className="lumo-capability-add"><input aria-label={`${label}：自定义名称`} aria-invalid={!!error} aria-describedby={error ? errorId : undefined} value={name} maxLength={CAPABILITY_LIMITS.name} placeholder="自定义能力，如数据分析" disabled={disabled || value.length >= CAPABILITY_LIMITS.count} onChange={event => { setName(event.target.value); setError('') }} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); if (name.trim()) add() } }} />
      <ChatButton type="button" aria-label={`${label}：添加自定义能力`} disabled={disabled || !name.trim() || value.length >= CAPABILITY_LIMITS.count} onClick={add}>添加</ChatButton></div>
    {error ? <small id={errorId} role="alert">{error}</small> : null}
  </fieldset>
}
