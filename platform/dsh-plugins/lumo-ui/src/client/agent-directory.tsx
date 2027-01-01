import { useEffect, useRef, useState } from 'react'
import type { AgentProfile } from '../../../acp-engines/src/agent-directory.ts'
import type { EngineProbeView } from './acp-session-panel.tsx'
import type { AgentSeed } from './development-tools.tsx'
import { acpCall, scopeKey, type SessionIdentity } from './acp-session-state.ts'
import { EngineModelPicker } from './engine-model-picker.tsx'
import { ChatButton } from './chat-button.tsx'
import { AddIcon, RefreshIcon } from './chat-icons.tsx'
import type { RoomView } from '../../../acp-engines/src/role-room-model.ts'
import { resolveToolModelId, toolDefaultModelId } from '../../../acp-engines/src/tool-model-view.ts'
import { EngineLogo } from './engine-logo.tsx'
import { capabilityLabel } from '../../../acp-engines/src/role-capabilities.ts'
import { RoleResponsibilitiesEditor } from './role-responsibilities.tsx'
import { SmartDispatch } from './smart-dispatch.tsx'
import './agent-directory.css'

type Draft = Pick<AgentProfile, 'id' | 'name' | 'engineId' | 'instruction' | 'modelId' | 'capabilities' | 'skills' | 'visibility'>
export const AgentDirectory = ({ identity, engines, seed, group, tools, room }: {
  room?: RoomView | undefined; identity: string; engines: EngineProbeView[]; seed?: AgentSeed | undefined; group(agents: AgentProfile[]): void; tools(): void
}) => {
  const [agents, setAgents] = useState<AgentProfile[]>([]), [selected, setSelected] = useState<string[]>([])
  const [draft, setDraft] = useState<Draft | undefined>(() => seed ? { id: crypto.randomUUID(), name: '', instruction: '', ...seed } : undefined)
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [loaded, setLoaded] = useState(false), [deleting, setDeleting] = useState('')
  const [modelCwd, setModelCwd] = useState(''), [owner, setOwner] = useState('')
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const toolName = (id: string) => engines.find(engine => engine.id === id)?.label ?? id
  const matches = (item: Draft) => [item.name, item.engineId, toolName(item.engineId), item.modelId, item.instruction, ...item.skills ?? []].join(' ').toLowerCase().includes(needle)
  const shown = agents.filter(matches)
  const members = room?.roles.map(role => {
    const config = engines.find(engine => engine.id === role.engineId)?.configModel
    const modelId = resolveToolModelId(config, room.sessionModels?.[role.id]?.currentModelId ?? role.modelId) ?? toolDefaultModelId(config)
    return { role, modelId }
  }).filter(({ role, modelId }) => matches(role) || modelId?.toLowerCase().includes(needle)) ?? []
  const [revision, setRevision] = useState(0)
  const alive = useRef(false), writing = useRef(false)
  useEffect(() => {
    alive.current = true; setLoaded(false); const controller = new AbortController()
    void acpCall<{ agents: AgentProfile[]; identity: SessionIdentity }>('/lumo/api/acp/agents', { signal: controller.signal }).then(r => {
      if (!alive.current || controller.signal.aborted) return
      if (scopeKey(r.identity) !== identity || !Array.isArray(r.agents)) throw new Error('Agent 通讯录身份已变化，请刷新工作台')
      setSelected(ids => ids.filter(id => r.agents.some(agent => agent.id === id)))
      setAgents(r.agents); setOwner(r.identity.userId); setLoaded(true)
    }).catch(e => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e)) })
    return () => { alive.current = false; controller.abort() }
  }, [identity, revision])
  const save = async (remove?: string) => {
    if (writing.current || !loaded) return
    writing.current = true; setBusy(true); setError('')
    try {
      const result = await acpCall<{ agent?: AgentProfile; identity: SessionIdentity }>(remove ? `/lumo/api/acp/agents/${remove}/delete` : '/lumo/api/acp/agents', { method: 'POST', body: JSON.stringify(remove ? {} : { ...draft, visibility: draft?.visibility ?? 'personal' }) })
      if (!alive.current) return
      if (scopeKey(result.identity) !== identity) { setAgents([]); setSelected([]); setDraft(undefined); setLoaded(false); throw new Error('身份已变化，请刷新工作台') }
      if (remove) { setAgents(list => list.filter(a => a.id !== remove)); setSelected(ids => ids.filter(id => id !== remove)); setDeleting('') }
      else if (result.agent) { const agent = result.agent; setAgents(list => [...list.filter(a => a.id !== agent.id), agent]); setDraft(undefined); setQuery('') }
    } catch (e) { if (alive.current) setError(e instanceof Error ? e.message : String(e)) }
    finally { writing.current = false; if (alive.current) setBusy(false) }
  }
  return <section className="lumo-directory" aria-label="Agent 通讯录"><header>
      <h2>Agent 通讯录</h2>
      <ChatButton type="button" variant="primary" disabled={busy || !loaded || !!draft} onClick={() => setDraft({ id: crypto.randomUUID(), name: '', engineId: engines.find(e => e.available)?.id ?? 'codex', instruction: '' })}><AddIcon size={15} />创建 Agent</ChatButton>
    </header>
    <div className="lumo-role-toolbar">
      <input type="search" aria-label="搜索 Agent" placeholder="搜索名称、工具、职责或技能" value={query} onChange={e => setQuery(e.target.value)} />
      {loaded && agents.length > 0 && <SmartDispatch kind="directory" key={identity} identity={identity}
        disabled={busy || !!draft || selected.length >= 6 || selected.length === agents.length} engines={engines}
        targets={agents.filter(a => !selected.includes(a.id)).map(role => ({ role, id: role.id, name: role.name, engineId: role.engineId, current: role.modelId }))}
        apply={({target}) => {
          setQuery('')
          setSelected(ids => ids.length >= 6 || ids.includes(target.id) ? ids : [...ids, target.id])
          return true
        }} />}
      <ChatButton type="button" variant="ghost" onClick={tools}>管理开发工具与模型</ChatButton>
      <ChatButton type="button" variant="ghost" disabled={busy} onClick={() => { setError(''); setRevision(value => value + 1) }}><RefreshIcon size={14} />刷新通讯录</ChatButton>
    </div>
    {!loaded && !error ? <p role="status">正在读取通讯录…</p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {draft ? <form className="lumo-agent-editor" onSubmit={e => { e.preventDefault(); void save() }}><fieldset disabled={busy}><legend><span className="lumo-engine-heading"><EngineLogo engineId={draft.engineId} small /><span>{agents.some(a => a.id === draft.id) ? '编辑 Agent' : '创建 Agent'}</span></span></legend>
      <label>Agent 名称<input aria-label="Agent 名称" autoFocus required maxLength={60} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
      <label>保存范围<select aria-label="Agent 保存范围" value={draft.visibility ?? 'personal'} onChange={event => setDraft({ ...draft, visibility: event.target.value as 'personal' | 'shared' })}><option value="personal">个人角色 · 自己跨项目复用</option><option value="shared">通用角色 · 当前组织内复用</option></select></label>
      <label>开发工具<select aria-label="Agent 开发工具" value={draft.engineId} onChange={e => { const { modelId: _, ...next } = draft; setDraft({ ...next, engineId: e.target.value }) }}>{!engines.some(e => e.id === draft.engineId) ? <option>{draft.engineId}</option> : null}{engines.map(e => <option key={e.id} value={e.id}>{e.label}{e.available ? '' : '（未就绪）'}</option>)}</select></label>
      <EngineModelPicker key={`${draft.id}:${draft.engineId}`} engineId={draft.engineId} identity={identity} configModel={engines.find(e => e.id === draft.engineId)?.configModel} available={engines.some(e => e.id === draft.engineId && e.available)} cwd={modelCwd} setCwd={setModelCwd} modelId={draft.modelId} disabled={busy} setModelId={id => { const next = { ...draft }; if (id) next.modelId = id; else delete next.modelId; setDraft(next) }} />
      <RoleResponsibilitiesEditor key={draft.id} label="Agent" value={draft} options={agents.flatMap(agent => agent.capabilities ?? [])} disabled={busy} onChange={patch => setDraft({ ...draft, ...patch })} />
      <div className="lumo-role-toolbar"><button type="submit" disabled={!loaded}>保存 Agent</button><button type="button" onClick={() => setDraft(undefined)}>取消编辑</button></div>
    </fieldset></form> : null}
    {room ? <section aria-label="当前群组成员"><h3>{room.name}<small>群组成员 · {members.length} 位</small></h3>
      {!members.length ? <p role="status">没有匹配的群组成员。</p> : null}
      {members.map(({ role, modelId }) => <div className="lumo-directory-member" key={role.id}>
        <EngineLogo engineId={role.engineId} /><div className="lumo-member-info">
          <div><strong>{role.name}</strong>{role.id === room.coordinatorId ? <span>协调助理</span> : null}</div>
          <small>{toolName(role.engineId)} · {modelId ?? '工具默认模型'}</small>
          <details><summary>成员职责</summary><p>{role.instruction}</p>{role.skills?.length ? <p>技能 · {role.skills.join('、')}</p> : null}</details></div>
        <ChatButton type="button" disabled={busy || !loaded || !!draft} onClick={() => {
          setModelCwd(room.cwd)
          setDraft({ id: crypto.randomUUID(), visibility: 'personal', name: role.name, engineId: role.engineId, instruction: role.instruction,
            ...(role.modelId ? { modelId: role.modelId } : {}), ...(role.skills ? { skills: role.skills } : {}), ...(role.capabilities ? { capabilities: role.capabilities } : {}) })
        }}>另存为 Agent</ChatButton>
      </div>)}
    </section> : null}
    <section aria-label="已保存的 Agent">
    <header><h3>已保存的 Agent <small>{shown.length} 位</small></h3>
      {agents.length > 0 ? <ChatButton type="button" disabled={busy || !loaded || selected.length < 2 || selected.length > 6} onClick={() => group(selected.flatMap(id => agents.find(a => a.id === id) ?? []))}>组建群组（{selected.length}/6）</ChatButton> : null}
    </header>
    {agents.length > 0 ? <p className="lumo-muted">选择 2–6 位 Agent 组建群组。修改通讯录不会改变已有群组。</p> : null}
    <div className="lumo-role-roster">{shown.map(agent => <article key={agent.id} data-selected={selected.includes(agent.id)}><label className="lumo-agent-check"><input type="checkbox" checked={selected.includes(agent.id)} disabled={!selected.includes(agent.id) && selected.length >= 6} onChange={e => setSelected(ids => e.target.checked ? [...ids, agent.id] : ids.filter(id => id !== agent.id))} /><EngineLogo engineId={agent.engineId} small />{agent.name}</label>
      <span>{engines.find(e => e.id === agent.engineId)?.label ?? agent.engineId} · {agent.modelId ?? '工具默认模型'}</span><details className="lumo-role-definition-preview"><summary>查看职责与专家定义</summary><p>{agent.instruction}</p></details>
      {agent.capabilities?.length ? <small>{agent.capabilities.map(capabilityLabel).join(' · ')}</small> : null}
      <small>{agent.visibility === 'shared' ? '通用角色' : '个人角色'}{agent.skills?.length ? ` · Skill：${agent.skills.join('、')}` : ''}</small>
      <div className="lumo-role-toolbar"><button type="button" disabled={busy || !!draft} onClick={() => setDraft(agent.userId === owner ? agent : { ...agent, id: crypto.randomUUID(), visibility: 'personal' })}>{agent.userId === owner ? '编辑' : '复制为个人角色'}</button>{agent.userId === owner ? <button type="button" disabled={busy || !!draft} onClick={() => setDeleting(agent.id)}>移除</button> : null}
        {deleting === agent.id ? <><button type="button" disabled={busy} onClick={() => void save(agent.id)}>确认移出通讯录</button><button type="button" disabled={busy} onClick={() => setDeleting('')}>取消</button></> : null}</div>
    </article>)}</div>{loaded && !shown.length ? <p className="lumo-directory-empty">{query ? '没有匹配的已保存 Agent。' : room ? '可以把上方群组成员另存为个人 Agent，也可以创建新 Agent。' : '创建第一个 Agent，再选择两位或更多成员建立协作群组。'}</p> : null}
    </section>
  </section>
}
