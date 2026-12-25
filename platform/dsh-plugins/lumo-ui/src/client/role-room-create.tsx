import { selectRoomAdapter, missingAdapterCapabilities, adapterCapabilityLabels } from '../../../acp-engines/src/room-adapter-capabilities.ts'
import { AgentProjectPicker } from './agent-project-picker.tsx'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import type { EngineProbeView } from './acp-session-panel.tsx'
import type { AgentProfile } from '../../../acp-engines/src/agent-directory.ts'
import type { RoomRole } from '../../../acp-engines/src/role-room-model.ts'
import type { RoomConfig } from '../../../acp-engines/src/role-room-model.ts'
import { RoomAppearanceFields, DEFAULT_APPEARANCE } from './room-appearance.tsx'
import { EngineLogo } from './engine-logo.tsx'
import { ChatButton } from './chat-button.tsx'
import { RefreshIcon, SettingsIcon, SkillIcon } from './chat-icons.tsx'
import { RoleResponsibilitiesEditor } from './role-responsibilities.tsx'
import { ROOM_SCENARIOS, scenarioRoles, scenarioSkills, type RoomScenarioID } from '../../../acp-engines/src/room-scenarios.ts'
import { acpCall, scopeKey, type SessionIdentity } from './acp-session-state.ts'
import type { AgentSkill } from '../../../acp-engines/src/prompt-context.ts'
import { EngineModelPicker, ModelCatalogNotice } from './engine-model-picker.tsx'
import './role-room-create.css'

const defaultScenario = ROOM_SCENARIOS.find(scenario => scenario.id === 'development')!
export const RoleRoomCreate = ({ engines, engineNotice, busy, create, initialAgents, recentProjects = [], refreshEngines, manageTools, identity }: { identity?: string; recentProjects?: string[]; engines: EngineProbeView[]; engineNotice?: string; initialAgents?: AgentProfile[] | undefined; busy: boolean; create(config: RoomConfig): Promise<boolean>; refreshEngines?(): void; manageTools?(): void }) => {
  const available = engines.filter(engine => engine.available)
  const [scenarioId, setScenarioId] = useState<RoomScenarioID | 'custom'>(initialAgents?.length ? 'custom' : 'development')
  const scenario = ROOM_SCENARIOS.find(item => item.id === scenarioId)
  const [goal, setGoal] = useState(''), [inputs, setInputs] = useState(''), [deliverables, setDeliverables] = useState(defaultScenario.deliverables)
  const [name, setName] = useState(initialAgents?.length ? '我的协作团队' : defaultScenario.name), [cwd, setCwd] = useState(''), [roles, setRoles] = useState<RoomRole[]>(() => initialAgents?.length ? initialAgents.map(a => ({ id: a.id, agentId: a.id, name: a.name, engineId: a.engineId, instruction: a.instruction, ...(a.skills ? { skills: [...a.skills] } : {}), ...(a.modelId ? { modelId: a.modelId } : {}), ...(a.capabilities ? { capabilities: [...a.capabilities] } : {}) })) : scenarioRoles(defaultScenario, available)), [coordinatorId, setCoordinator] = useState(initialAgents?.[0]?.id ?? 'assistant')
  // Detection may arrive after the form mounts. Fill only unselected roles;
  // a refresh must never replace a user's chosen engine or a saved Agent.
  useEffect(() => {
    if (available.length) setRoles(rows => rows.map((role, index) => role.engineId ? role : { ...role, engineId: selectRoomAdapter(available, role.requiredAdapterCapabilities, scenario?.roles.find(item => item.template === role.id)?.preferred, index) }))
  }, [engines])
  const [skillNotice, setSkillNotice] = useState('')
  const [skillRevision, setSkillRevision] = useState(0)
  const automaticSkills = useRef(new Map<string, string[]>())
  const customizedSkills = useRef(new Set<string>())
  useEffect(() => {
    const previous = automaticSkills.current
    automaticSkills.current = new Map()
    setRoles(rows => rows.map(role => previous.has(role.id) ? { ...role, skills: (role.skills ?? []).filter(skill => !previous.get(role.id)!.includes(skill)) } : role))
    if (!identity || !cwd.trim() || !scenario) { setSkillNotice(''); return }
    // Reserve the status line while debouncing so role fields stay in place.
    setSkillNotice('正在匹配工作区已安装的技能…')
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void acpCall<{ skills: AgentSkill[]; complete: boolean; identity: SessionIdentity }>('/lumo/api/acp/rooms/scenario-skills', { method: 'POST', body: JSON.stringify({ cwd }), signal: controller.signal }).then(result => {
        if (controller.signal.aborted) return
        if (!result.identity || scopeKey(result.identity) !== identity) throw new Error('身份已变化，请刷新 Agent 工作台')
        if (!Array.isArray(result.skills)) throw new Error('技能目录响应无效')
        const names = result.skills.map(skill => skill.name)
        const assignments = new Map(scenario.roles.filter(role => !customizedSkills.current.has(role.template)).map(role => [role.template, scenarioSkills(scenario, role.template, names)]))
        automaticSkills.current = assignments
        setRoles(rows => rows.map(role => ({ ...role, skills: [...new Set([...(role.skills ?? []), ...(assignments.get(role.id) ?? [])])].slice(0, 4) })))
        const count = new Set([...assignments.values()].flat()).size
        setSkillNotice(`${count ? `已匹配 ${count} 个工作区技能` : '当前工作区没有匹配的场景技能，成员将使用已有工具完成任务'}${result.complete ? '' : '；技能目录尚未完整，可在成员设置中补充'}。`)
      }).catch(reason => { if (!controller.signal.aborted) setSkillNotice(`暂未自动匹配技能：${reason instanceof Error ? reason.message : String(reason)}。可在高级配置中调整。`) })
    }, 350)
    return () => { clearTimeout(timer); controller.abort() }
  }, [identity, cwd, scenarioId, skillRevision])
  const chooseScenario = (id: RoomScenarioID | 'custom') => {
    setScenarioId(id)
    const next = ROOM_SCENARIOS.find(item => item.id === id)
    if (!next) return
    automaticSkills.current.clear(); customizedSkills.current.clear()
    const nextRoles = scenarioRoles(next, available)
    setRoles(nextRoles); setCoordinator(nextRoles[0]!.id); setName(next.name); setDeliverables(next.deliverables)
  }
  const [appearance, setAppearance] = useState(DEFAULT_APPEARANCE)
  const request = useRef<{ signature: string; id: string } | undefined>(undefined)
  const update = (id: string, key: 'name' | 'engineId', value: string) => setRoles(rows => rows.map(r => {
    if (r.id !== id) return r
    const next = { ...r, [key]: value }
    if (key === 'engineId') delete next.modelId
    return next
  }))
  const validationMessage = () => {
    if (!cwd.trim()) return '请选择协作工作区目录'
    if (!name.trim()) return '请填写团队名称'
    if (scenario && (!goal.trim() || !deliverables.trim())) return '请填写协作目标和交付要求'
    for (const [index, role] of roles.entries()) {
      const member = `角色 ${index + 1}`
      if (!role.name.trim() || !role.instruction.trim()) return `请在高级配置中填写${member}的${!role.name.trim() ? '名称' : '职责'}`
      const engine = available.find(e => e.id === role.engineId)
      if (!engine || missingAdapterCapabilities(role.requiredAdapterCapabilities, engine.adapterCapabilities).length) return `请在高级配置中为${member}选择兼容的工具`
    }
    if (new Set(roles.map(r => r.name.trim())).size !== roles.length) return '请在高级配置中为每个角色设置不同的名称'
    return ''
  }
  const issue = validationMessage()
  const statusId = useId()
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || issue) return
    const brief = scenario ? { scenario: scenario.id, goal: goal.trim(), inputs: inputs.trim(), deliverables: deliverables.trim() } : undefined
    const config = { name, cwd, coordinatorId, roles, appearance, ...(brief ? { brief } : {}) }
    const signature = JSON.stringify(config)
    if (request.current?.signature !== signature) request.current = { signature, id: crypto.randomUUID() }
    await create({ id: request.current.id, ...config })
  }
  return <form className="lumo-role-create" onSubmit={event => void submit(event)}>
    <header><h2>新建协作群组</h2><p>创建时仅保存配置，发送第一条消息后才启动工具。</p></header>
    <div className="lumo-role-fields"><label>团队名称<input aria-label="团队名称" value={name} disabled={busy} required maxLength={80} onChange={e => setName(e.target.value)} /></label>
      <AgentProjectPicker value={cwd} onChange={setCwd} recent={recentProjects} label="协作工作区目录" disabled={busy} /></div>
    <fieldset className="lumo-room-scenario" aria-label="任务要求" disabled={busy}>
      <div className="lumo-scenario-choice">
        <label>协作场景<select aria-label="协作场景" value={scenarioId} onChange={event => chooseScenario(event.target.value as RoomScenarioID | 'custom')}><option value="custom">自定义团队</option>{ROOM_SCENARIOS.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
        <p>{scenario?.description ?? '保留自定义成员和职责，在创建后发起任务。'}</p>
      </div>
      {scenario ? <><label className="lumo-scenario-goal">协作目标<textarea aria-label="协作目标" required maxLength={1800} rows={2} value={goal} onChange={event => setGoal(event.target.value)} placeholder="说明要解决的问题、面向谁，以及成功的标准" /></label>
        <label>输入资料<textarea aria-label="协作输入资料" maxLength={1800} rows={3} value={inputs} onChange={event => setInputs(event.target.value)} placeholder="列出项目内资料路径、来源及限制；也可创建后通过附件或项目文件选择器补充" /></label>
        <label>交付与验收<textarea aria-label="协作交付物" required maxLength={1800} rows={3} value={deliverables} onChange={event => setDeliverables(event.target.value)} /></label>
      </> : null}
    </fieldset>
    <section className="lumo-create-members" aria-label="协作成员">
      <div className="lumo-role-toolbar">
        <h3>协作成员</h3>
        <small role="status">{engines.length ? `已检测到 ${available.length} / ${engines.length} 个工具入口` : engineNotice}</small>
        {refreshEngines ? <ChatButton type="button" variant="ghost" className="lumo-chat-icon-button" disabled={busy} aria-label="重新检测群组工具" title="重新检测工具" onClick={refreshEngines}><RefreshIcon size={15} /></ChatButton> : null}
        <div className="lumo-create-actions">
          {manageTools ? <ChatButton type="button" variant="ghost" onClick={manageTools}><SettingsIcon size={15} />工具与模型</ChatButton> : null}
          {identity && scenario ? <ChatButton type="button" variant="ghost" disabled={busy || !cwd.trim()} onClick={() => setSkillRevision(value => value + 1)}><SkillIcon size={15} />重新匹配场景技能</ChatButton> : null}
        </div>
      </div>
      {roles.some(role => !role.engineId && role.requiredAdapterCapabilities?.length) ? <p role="status">部分角色缺少具备必要能力的引擎，请安装或配置兼容工具后重新检测。</p> : null}
      {skillNotice ? <p role="status">{skillNotice}</p> : null}
      <ol className="lumo-new-members" aria-label="群组成员预览">{roles.map(role => <li key={role.id}>
        <EngineLogo engineId={role.engineId} small />
        <div><strong>{role.name || '未命名角色'}{role.id === coordinatorId ? <em>主导</em> : null}</strong>
          <small>{engines.find(e => e.id === role.engineId)?.label ?? (role.engineId || '请选择工具')}</small></div>
      </li>)}</ol>
      {scenario ? <p>成员按以上顺序协作。创建后可检查首轮任务，再发送执行。</p> : null}
    </section>
    <details className="lumo-room-advanced" open={scenarioId === 'custom' ? true : undefined}><summary>高级配置：成员、工具与外观</summary>
    <RoomAppearanceFields value={appearance} onChange={setAppearance} engines={roles.map(r => r.engineId)} disabled={busy} />
    {identity ? <ModelCatalogNotice /> : null}
    <div className="lumo-role-cards">{roles.map((role, index) => <fieldset key={role.id} disabled={busy}>
      <legend><span className="lumo-engine-heading"><EngineLogo engineId={role.engineId} small /><span>角色 {index + 1}</span></span></legend>
      <label>名称<input aria-label={`角色 ${index + 1} 名称`} value={role.name} required maxLength={60} onChange={e => update(role.id, 'name', e.target.value)} /></label>
      <label>执行引擎<select aria-label={`角色 ${index + 1} 引擎`} value={role.engineId} onChange={e => update(role.id, 'engineId', e.target.value)}>
        {!engines.some(e => e.id === role.engineId) ? <option value={role.engineId}>{role.engineId ? `${role.engineId}（未检测到）` : '请选择已就绪的工具'}</option> : null}
        <optgroup label="已检测到入口">{available.map(engine => <option key={engine.id} value={engine.id}>{engine.label}{engine.launchKind === 'on-demand' ? '（按需启动）' : ''}</option>)}</optgroup>
        {engines.some(e => !e.available) ? <optgroup label="未就绪">{engines.filter(e => !e.available).map(engine => <option key={engine.id} value={engine.id} disabled title={engine.reason}>{engine.label} · {engine.reason || '未检测到启动入口'}</option>)}</optgroup> : null}
      </select></label>
      {identity ? <EngineModelPicker sharedNotice key={role.engineId} identity={identity} engineId={role.engineId} available={available.some(engine => engine.id === role.engineId)} configModel={available.find(engine => engine.id === role.engineId)?.configModel} cwd={cwd} setCwd={setCwd} hideWorkspace label={`角色 ${index + 1} 模型`} modelId={role.modelId} disabled={busy} setModelId={modelId => setRoles(rows => rows.map(row => { if (row.id !== role.id) return row; const next = { ...row }; if (modelId) next.modelId = modelId; else delete next.modelId; return next }))} /> : null}
      {role.engineId && !available.some(e => e.id === role.engineId) ? <small role="status">{engines.find(e => e.id === role.engineId)?.reason ?? '所选工具未就绪，请在工具与模型中检查。'}</small> : null}
      {!identity ? <small>模型：{role.modelId ?? '工具默认模型'} · 可在连接后调整</small> : null}
      <RoleResponsibilitiesEditor label={`角色 ${index + 1}`} value={role} library={identity ? { identity, engineId: role.engineId, name: role.name, modelId: role.modelId } : undefined} options={roles.flatMap(row => row.capabilities ?? [])} disabled={busy} onChange={patch => { if (JSON.stringify(patch.skills ?? []) !== JSON.stringify(role.skills ?? [])) { automaticSkills.current.delete(role.id); customizedSkills.current.add(role.id) }; setRoles(rows => rows.map(row => row.id === role.id ? { ...row, ...patch } : row)) }} />
      {role.requiredAdapterCapabilities?.length ? <small role="status">需要：{role.requiredAdapterCapabilities.map(key => adapterCapabilityLabels[key]).join('、')} · {missingAdapterCapabilities(role.requiredAdapterCapabilities, engines.find(engine => engine.id === role.engineId)?.adapterCapabilities).length ? '所选引擎尚未声明所需能力，不能提交' : '已匹配；执行前将再次校验实际握手'}</small> : null}
      <ChatButton type="button" variant="ghost" disabled={roles.length <= 2} onClick={() => { const rest = roles.filter(r => r.id !== role.id); setRoles(rest); if (coordinatorId === role.id) setCoordinator(rest[0]!.id) }}>移除角色 {index + 1}</ChatButton>
    </fieldset>)}</div>
    <div className="lumo-role-toolbar"><ChatButton type="button" disabled={busy || roles.length >= 6} onClick={() => setRoles([...roles, { id: crypto.randomUUID(), name: '', instruction: '', engineId: available[roles.length % available.length]?.id ?? '' }])}>添加角色</ChatButton>
      <label>协调助理<select aria-label="协调助理" value={coordinatorId} onChange={e => setCoordinator(e.target.value)}>{roles.map(r => <option key={r.id} value={r.id}>{r.name || '未命名角色'}</option>)}</select></label>
    </div></details>
    <footer className="lumo-create-footer"><ChatButton type="submit" variant="primary" disabled={busy || !!issue} aria-describedby={statusId}>创建协作房间</ChatButton>
      <small role="status" id={statusId}>{issue || `已选 ${roles.length} 位成员`}</small></footer>
  </form>
}
