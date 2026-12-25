import type { SessionModels } from '../../../acp-engines/src/session-models.ts'

export const AgentModelSelect = ({ models, value, disabled, allowDefault = false, defaultLabel, label = '模型', compact = false, load, loading = false, onChange }: {
  models?: SessionModels | null | undefined; value?: string | undefined; disabled?: boolean | undefined; allowDefault?: boolean; label?: string; compact?: boolean
  defaultLabel?: string | undefined
  load?(): void; loading?: boolean; onChange(id: string): void
}) => {
  const selected = allowDefault ? value ?? '' : models?.currentModelId ?? value ?? ''
  const current = models?.availableModels.find(model => model.id === selected)
  return <label className={`lumo-agent-model${compact ? ' lumo-agent-model-compact' : ''}`}><span>{label}</span>
    {models === undefined && load ? <button type="button" className="lumo-model-load" title={selected || `选择${label}`} aria-label={`选择${label}`} aria-busy={loading} disabled={disabled || loading} onClick={load}>{loading ? '正在读取模型…' : selected || '选择模型'}</button>
      : <select aria-label={label} title={current && current.name !== selected ? `${current.name} · ${selected}` : selected || defaultLabel} value={selected} disabled={disabled || (!models?.availableModels.length && !(allowDefault && selected))} onChange={e => onChange(e.target.value)}>
      {allowDefault || !selected ? <option value="">{defaultLabel ?? '使用工具默认模型'}</option> : null}
      {selected && !models?.availableModels.some(m => m.id === selected) ? <option value={selected}>{selected}（当前配置）</option> : null}
      {models?.availableModels.map(model => <option key={model.id} value={model.id} title={model.description}>{model.name === model.id ? model.id : `${model.name} · ${model.id}`}{model.id === 'default' && model.description ? ` · ${model.description}` : ''}</option>)}
    </select>}
    {!compact && current?.description ? <small>{current.description}</small> : null}
    {!compact && !load && !models?.availableModels.length ? <small>此工具未返回可切换的模型列表，使用工具自身配置。</small> : null}
  </label>
}
