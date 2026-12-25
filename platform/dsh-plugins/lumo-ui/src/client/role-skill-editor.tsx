import { useState } from 'react'
import type { AgentSkill } from '../../../acp-engines/src/prompt-context.ts'
import { acpCall } from './acp-session-state.ts'
import { ChatButton } from './chat-button.tsx'

export function RoleSkillEditor({ label, value = [], disabled, onChange, scopePath }: {
  label: string; value?: string[] | undefined; disabled: boolean; onChange(value: string[]): void; scopePath?: string | undefined
}) {
  const [name, setName] = useState(''), [error, setError] = useState(''), [skills, setSkills] = useState<AgentSkill[]>([]), [busy, setBusy] = useState(false)
  const add = (name: string) => {
    const id = name.trim()
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(id)) { setError('请输入 Skill 标识，例如 frontend-design'); return }
    if (value.includes(id)) { setError('此 Skill 已引用'); return }
    if (value.length >= 4) { setError('每个角色最多引用 4 个 Skill'); return }
    onChange([...value, id]); setName(''); setError('')
  }
  const load = async () => {
    setBusy(true); setError('')
    try {
      const result = await acpCall<{ skills: AgentSkill[]; complete: boolean }>(`${scopePath}/skills`)
      setSkills(result.skills); if (!result.complete) setError('Skill 目录尚未加载完整，可重试')
    } catch (error) { setError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }
  return <fieldset className="lumo-role-skills" disabled={disabled}><legend>引用 Skill · {value.length}/4</legend>
    <div className="lumo-role-skill-tags">{value.map(skill => <ChatButton key={skill} type="button" variant="ghost" aria-label={`${label} 移除 Skill ${skill}`} onClick={() => onChange(value.filter(item => item !== skill))}>{skill} ×</ChatButton>)}</div>
    <div className="lumo-capability-add"><input aria-label={`${label} Skill 标识`} value={name} maxLength={64} placeholder="Skill 标识，如 frontend-design" onChange={event => setName(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); add(name) } }} />
      <ChatButton type="button" aria-label={`${label} 引用 Skill`} onClick={() => add(name)} disabled={value.length >= 4}>引用</ChatButton></div>
    {scopePath ? <ChatButton type="button" variant="ghost" disabled={busy} onClick={() => void load()}>{busy ? '正在读取 Skill…' : '浏览项目 Skill'}</ChatButton> : null}
    {skills.length ? <select aria-label={`${label} 可用 Skill`} value="" onChange={event => { if (event.target.value) add(event.target.value) }}><option value="">选择项目已安装的 Skill</option>{skills.map(skill => <option key={skill.name} value={skill.name} disabled={value.includes(skill.name)}>{skill.name} · {skill.description}</option>)}</select> : null}
    <small>随角色保存，执行时读取 Skill 指引；请使用当前项目可访问的 Skill。</small>
    {error ? <p role="alert">{error}</p> : null}
  </fieldset>
}
