import { localizedSkillName, localizedProvider, localizedSource, localizedSkillKind, localizedVisibility, localizedSkillDescription, localizedSkillWhenToUse, type RuntimeSkill } from './skill-labels.ts'
import { api } from './api.ts'
import { openSurface } from './surface-navigation.ts'
import { BusyButton, ConfirmButton, SpotlightCard, Section, Empty, Notice, WorkspaceHero, Metric } from './surface-shell.tsx'
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { SkillAccessPanel } from './cluster-panels.tsx'
import { rowsOf, type GovernanceSnapshot } from './management-data.ts'

interface SkillSnapshot { complete: boolean; skills: RuntimeSkill[]; error?: string }

interface GovernedSkill { id: string; realm: string; name: string; description?: string; kind: 'prompt' | 'workflow' | 'tool' | 'connector'; visibility: string; current_version: string; published_version?: string; published_digest?: string; published_by?: string; published_at?: string; created_by: string }
interface GovernedSkillVersion { realm: string; skill_id: string; version: string; content: string; digest: string; created_by: string; created_at: string }

export function SkillsSurface({ onClose }: { onClose: () => void }) {
  const [runtime, setRuntime] = useState<SkillSnapshot | null>(null)
  const [governance, setGovernance] = useState<GovernanceSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [creating, setCreating] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('')
  const [selectedName, setSelectedName] = useState('')
  const [selectedGoverned, setSelectedGoverned] = useState<GovernedSkill | null>(null)
  const [selectedVersion, setSelectedVersion] = useState<GovernedSkillVersion | null>(null)
  const [versionLoading, setVersionLoading] = useState(false)
  const [publishingVersion, setPublishingVersion] = useState(false)
  const [promotingVersion, setPromotingVersion] = useState(false)
  const [deletingSkill, setDeletingSkill] = useState('')
  const load = useCallback(async () => {
    setLoading(true); setError('')
    try {
      const [runtimeData, governanceData] = await Promise.all([api<SkillSnapshot>('/lumo/api/skills'), api<GovernanceSnapshot>('/lumo/api/governance')])
      setRuntime(runtimeData); setGovernance(governanceData)
      setSelectedName(current => current || runtimeData.skills[0]?.name || '')
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setLoading(false) }
  }, [])
  useEffect(() => { void load() }, [load])
  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    const fields = new FormData(form)
    const name = String(fields.get('name') ?? '').trim()
    const kind = String(fields.get('kind') ?? 'prompt')
    const description = String(fields.get('description') ?? '').trim()
    const version = String(fields.get('version') ?? '1.0.0').trim()
    const content = String(fields.get('content') ?? '').trim()
    if (!name) { setNotice('请输入技能名称。'); return }
    if (!content) { setNotice('请填写技能版本内容；治理目录不会创建没有来源内容的技能。'); return }
    setCreating(true)
    try {
      await api<GovernedSkill>('/lumo/api/governance/skills', { method: 'POST', body: JSON.stringify({ name, kind, description, current_version: version, content, visibility: 'private' }) })
      form.reset(); setNotice(governance?.local ? `本地技能「${name}」已创建并载入运行时。` : `私有${kind === 'workflow' ? '工作流' : '提示词'}技能「${name}」的 ${version} 内容已进入治理目录。`); await load()
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setCreating(false) }
  }
  const viewGoverned = async (skill: GovernedSkill) => {
    setSelectedGoverned(skill); setSelectedVersion(null); setVersionLoading(true)
    try {
      setSelectedVersion(await api<GovernedSkillVersion>(`/lumo/api/governance/skills/${encodeURIComponent(skill.id)}/versions/${encodeURIComponent(skill.current_version)}`))
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setVersionLoading(false) }
  }
  const createVersion = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    if (selectedGoverned === null) return
    const fields = new FormData(event.currentTarget)
    const version = governance?.local ? selectedGoverned.current_version : String(fields.get('version') ?? '').trim()
    const content = String(fields.get('content') ?? '').trim()
    if (!version || !content) { setNotice('新版本号和内容均为必填。'); return }
    setPublishingVersion(true)
    try {
      if (governance?.local) {
        await api<GovernedSkill>(`/lumo/api/governance/skills/${encodeURIComponent(selectedGoverned.id)}`, { method: 'PATCH', body: JSON.stringify({ description: String(fields.get('description') ?? '').trim(), content }) })
        const next = await api<GovernedSkillVersion>(`/lumo/api/governance/skills/${encodeURIComponent(selectedGoverned.id)}/versions/${encodeURIComponent(version)}`)
        setSelectedVersion(next)
        setNotice(`本地技能「${selectedGoverned.name}」已修改并重新载入运行时。`)
      } else {
        const next = await api<GovernedSkillVersion>(`/lumo/api/governance/skills/${encodeURIComponent(selectedGoverned.id)}/versions`, { method: 'POST', body: JSON.stringify({ version, content }) })
        setSelectedVersion(next); setSelectedGoverned({ ...selectedGoverned, current_version: next.version }); form.reset()
        setNotice(`已保存不可覆盖的治理版本 ${next.version}；它尚未自动发布到运行时。`)
      }
      await load()
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setPublishingVersion(false) }
  }
  const deleteGoverned = async (skill: GovernedSkill) => {
    setDeletingSkill(skill.id)
    try {
      await api(`/lumo/api/governance/skills/${encodeURIComponent(skill.id)}`, { method: 'DELETE' })
      if (selectedGoverned?.id === skill.id) { setSelectedGoverned(null); setSelectedVersion(null) }
      setNotice(`本地技能「${skill.name}」已删除。`)
      await load()
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setDeletingSkill('') }
  }
  const publishVersion = async () => {
    if (selectedGoverned === null || selectedVersion === null) return
    setPromotingVersion(true)
    try {
      const published = await api<GovernedSkill>(`/lumo/api/governance/skills/${encodeURIComponent(selectedGoverned.id)}/versions/${encodeURIComponent(selectedVersion.version)}/publish`, { method: 'POST' })
      setSelectedGoverned(published)
      setNotice(`已将不可变版本 ${selectedVersion.version} 发布为运行时快照。节点仍需由 Provisioner 对账并安装后才会实际调用。`)
      await load()
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setPromotingVersion(false) }
  }
  const governed = rowsOf<GovernedSkill>(governance?.catalog, 'skills')
  const effective = rowsOf<GovernedSkill>(governance?.effective, 'skills')
  const skills = runtime?.skills ?? []
  const filteredSkills = useMemo(() => skills.filter(skill => `${localizedSkillName(skill.name)} ${localizedSkillDescription(skill)} ${localizedProvider(skill.provider)}`.toLowerCase().includes(filter.toLowerCase())), [filter, skills])
  const selected = skills.find(skill => skill.name === selectedName) ?? filteredSkills[0]
  return <div className="lumo-surface lumo-skills-surface lumo-workspace-page">
    <WorkspaceHero surface="skills" onClose={onClose} statement="查看运行时技能，管理可用版本。" description="技能目录、调用策略和治理版本集中在此处。">
      <div className={'lumo-workspace-status' + (error ? ' degraded' : '')}><span>技能状态</span><b><i aria-hidden="true" />{loading ? '正在同步' : error ? '目录不可用' : '目录已同步'}</b><dl><div><dt>运行时</dt><dd>{skills.length}</dd></div><div><dt>模型可调用</dt><dd>{skills.filter(skill => skill.invocation.modelInvocable).length}</dd></div><div><dt>治理目录</dt><dd>{governed.length}</dd></div></dl><small>{governance?.local ? '本地技能管理' : governance?.catalog.ok ? '治理服务已连接' : '当前部署无治理目录'}</small></div>
    </WorkspaceHero>
    <div className="lumo-workspace-toolbar"><button type="button" className="lumo-button lumo-secondary" onClick={() => openSurface('connectors')}>连接器管理</button><BusyButton className="lumo-secondary" busy={loading} onClick={() => void load()}>重新同步</BusyButton></div>
    {error ? <Notice error>{error}</Notice> : null}{notice ? <Notice close={() => setNotice('')}>{notice}</Notice> : null}
    <div className="lumo-metric-grid"><Metric label="运行时可见" value={String(skills.length)} note={runtime?.complete === false ? '目录仍在收敛' : '目录已完整'} tone="mint" /><Metric label={governance?.local ? '本地自建' : '治理目录'} value={String(governed.length)} note={governance?.local ? '保存在桌面数据目录' : governance?.catalog.ok ? '集群目录' : '当前模式不可用'} /><Metric label="模型可调用" value={String(skills.filter(skill => skill.invocation.modelInvocable).length)} note="调用策略" /><Metric label="当前生效" value={String(effective.length)} note="生效策略" /></div>
    <Section title="运行时技能" meta={loading ? '正在读取技能目录' : '当前运行时快照'} actions={<label className="lumo-filter"><span>筛选</span><input value={filter} onChange={event => setFilter(event.target.value)} placeholder="技能名或提供方" /></label>}>
      {loading ? <div className="lumo-skill-grid">{[0, 1, 2, 3].map(index => <div className="lumo-skeleton-skill" key={index}><span /><div><b /><i /><i /></div></div>)}</div> : filteredSkills.length ? <div className="lumo-skill-layout"><div className="lumo-skill-grid">{filteredSkills.map((skill, index) => <SpotlightCard className={`lumo-skill-card ${selected?.name === skill.name ? 'selected' : ''}`} index={index} key={skill.name} onClick={() => setSelectedName(skill.name)}><span className="lumo-skill-mark">{localizedSkillName(skill.name).slice(0, 1)}</span><div><b>{localizedSkillName(skill.name)}</b><p>{localizedSkillDescription(skill)}</p><small>{localizedSkillWhenToUse(skill)}</small><footer><i>{localizedProvider(skill.provider)}</i><span>{skill.invocation.modelInvocable ? '模型可调用' : '仅用户可调用'}</span></footer></div></SpotlightCard>)}</div><aside className="lumo-inspector lumo-skill-inspector">{selected ? <><span className="lumo-inspector-label">技能检查</span><h3>技能详情 · {localizedSkillName(selected.name)}</h3><p>{localizedSkillDescription(selected)}</p><div className="lumo-detail-stack"><div><span>技能状态</span><b>运行时目录</b></div><div><span>来源</span><b>{localizedSource(selected.source)}</b></div><div><span>提供方</span><b>{localizedProvider(selected.provider)}</b></div><div><span>用户可调用</span><b>{selected.invocation.userInvocable ? '允许' : '关闭'}</b></div><div><span>模型可调用</span><b>{selected.invocation.modelInvocable ? '允许' : '关闭'}</b></div></div></> : <Empty>选择技能查看详细策略。</Empty>}</aside></div> : <Empty>当前技能目录没有匹配项。</Empty>}
    </Section>
    <Section title={governance?.local ? '创建本地技能' : '创建治理技能'} meta={governance?.local ? '保存后立即进入本机运行时' : '创建首个不可覆盖版本；初始为未发布草稿'}><form className="lumo-governance-form lumo-governance-skill-form lumo-skill-compose" onSubmit={create}><label><span>技能名称</span><input name="name" maxLength={120} placeholder="例如：campaign-review" /></label><label><span>技能类型</span><select name="kind" defaultValue="prompt"><option value="prompt">提示词技能</option><option value="workflow">工作流技能</option></select></label><label><span>首个版本</span><input name="version" defaultValue="1.0.0" maxLength={64} /></label><label className="wide"><span>用途说明</span><input name="description" maxLength={500} placeholder="说明它解决什么问题，以及何时使用" /></label><label className="wide"><span>版本内容</span><textarea name="content" aria-label="技能版本内容" maxLength={131072} rows={7} placeholder={'---\nname: campaign-review\ndescription: 审核营销活动内容\n---\n\n写入提示词、工作流约定或 Markdown 技能说明。'} /></label><BusyButton type="submit" busy={creating} className="lumo-primary">{governance?.local ? '创建技能' : '保存技能草稿'}</BusyButton></form><p className="lumo-form-hint">{governance?.local ? '技能保存在桌面应用数据目录，创建或修改后会立即刷新本机技能列表。' : '保存只创建治理草稿。发布要求内容含有效 SKILL.md frontmatter（名称须与技能名称一致、必须有 description）；realm_admin 选择的发布源仍须在受保护发布环境中签名为 Registry 制品，之后 Provisioner 才会验签、对账并安装到节点。'}</p></Section>
    <Section title={governance?.local ? '本地技能目录' : '治理技能目录'} meta={governance?.catalog.ok ? `${governed.length} 条` : `HTTP ${governance?.catalog.status ?? '未连接'}`}>
      {governed.length ? <div className="lumo-table-list lumo-skill-admin-list">{governed.map(skill => <div key={skill.id} className={selectedGoverned?.id === skill.id ? 'selected' : ''}><span><b>{localizedSkillName(skill.name)}</b><small>{skill.description || '未填写用途说明'} · 创建者 {skill.created_by}</small></span><i>{localizedSkillKind(skill.kind)}</i><em>{localizedVisibility(skill.visibility)} · 版本 {skill.current_version}</em><span className="lumo-row-actions"><button type="button" className="lumo-button lumo-secondary lumo-version-open" onClick={() => void viewGoverned(skill)}>{governance?.local ? '编辑' : '查看内容'}</button>{governance?.local ? <ConfirmButton busy={deletingSkill === skill.id} confirmLabel="确认删除" onConfirm={() => deleteGoverned(skill)}>删除</ConfirmButton> : null}</span></div>)}</div> : <Empty>{governance?.catalog.error || (governance?.local ? '尚未创建本地技能。' : '当前部署模式没有治理技能目录，运行时技能目录仍可独立使用。')}</Empty>}
    </Section>
    {selectedGoverned ? <Section title={`${governance?.local ? '编辑本地技能' : '治理版本'} · ${localizedSkillName(selectedGoverned.name)}`} meta={versionLoading ? '正在读取来源内容' : `当前版本 ${selectedGoverned.current_version}`}><div className="lumo-governed-version-layout"><div className="lumo-governed-source"><p>{selectedVersion ? `来源摘要 ${selectedVersion.digest} · 创建者 ${selectedVersion.created_by}` : '版本内容会显示在这里。'}</p><pre>{selectedVersion?.content ?? (versionLoading ? '正在读取…' : '未能读取该版本内容。')}</pre><small>{governance?.local ? '保存修改后，本机技能运行时会立即刷新。' : selectedGoverned.published_version === selectedVersion?.version ? `此版本已选为治理运行时源${selectedGoverned.published_digest ? ` · ${selectedGoverned.published_digest}` : ''}；还需由受信任发布器签名为 Registry Bundle，节点安装事实以 Provisioner 回报为准。` : '这是治理草稿内容，尚未成为可构建的运行时源。'}</small></div><form className="lumo-stacked-form lumo-version-form" onSubmit={createVersion}><b>{governance?.local ? '修改当前技能' : '保存新草稿版本'}</b>{governance?.local ? <label><span>用途说明</span><input name="description" maxLength={500} defaultValue={selectedGoverned.description ?? ''} /></label> : <label><span>新版本号</span><input name="version" maxLength={64} placeholder="例如：1.1.0" /></label>}<label><span>{governance?.local ? '技能内容' : '新版本内容'}</span><textarea key={selectedVersion?.digest ?? selectedGoverned.id} name="content" aria-label={governance?.local ? '编辑技能内容' : '新技能版本内容'} maxLength={131072} rows={7} defaultValue={governance?.local ? selectedVersion?.content ?? '' : undefined} placeholder={'---\nname: campaign-review\ndescription: 审核营销活动内容\n---\n\n写入技能说明。'} /></label><div className="lumo-form-actions"><BusyButton type="submit" busy={publishingVersion} className="lumo-primary">{governance?.local ? '保存修改' : '保存新版本'}</BusyButton>{governance?.local ? null : <BusyButton type="button" busy={promotingVersion} disabled={selectedVersion === null || selectedVersion.version === selectedGoverned.published_version} className="lumo-secondary" onClick={() => void publishVersion()}>发布为运行时源</BusyButton>}</div><small>{governance?.local ? '名称用于命令调用，创建后不可修改；用途说明和技能内容可以随时编辑。' : '仅创建者或 realm_admin 可以读取和写入来源；发布运行时源仅限 realm_admin。签名制品构建与节点实际安装分别由受保护发布器和 Provisioner 完成。'}</small></form></div></Section> : null}
    {selectedGoverned && !governance?.local ? <SkillAccessPanel key={selectedGoverned.id} request={api} skillID={selectedGoverned.id} version={selectedVersion?.version ?? selectedGoverned.current_version} /> : null}
  </div>
}
