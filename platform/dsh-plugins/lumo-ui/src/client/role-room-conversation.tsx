import { appendHandoff } from './handoff-context.ts'
import { MachineHandoffLauncher } from './machine-handoff-launcher.tsx'
import { ChatComposer, chatCommands } from './chat-composer.tsx'
import { ChatButton } from './chat-button.tsx'
import { AgentPermissionRequest } from './agent-permission-request.tsx'
import { TaskSourceConfirmation } from './task-source-confirmation.tsx'
import { ChatRemoteExecution } from './chat-remote-execution.tsx'
import { removeConversationDraft, readDraft, useConversationDraft, writeDraft } from './conversation-drafts.ts'
import { ConversationManagement, AttachmentStorage, ConversationSettingsSection } from './conversation-management.tsx'
import { usePromptContext } from './agent-composer-input.tsx'
import { CloseIcon, DownIcon } from './chat-icons.tsx'
import { AgentProjectPicker } from './agent-project-picker.tsx'
import { useChatAttachments } from './chat-attachments.tsx'
import { AcpSessionPanel } from './acp-session-panel.tsx'
import { EngineLogo } from './engine-logo.tsx'
import { AgentMarkdown, UserChatMessage, useChatScroll } from './agent-chat-message.tsx'
import { RoomLogo, RoomAppearanceFields, DEFAULT_APPEARANCE } from './room-appearance.tsx'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { LocalHandoffPreview } from './local-handoff-preview.tsx'
import type { RoomAppearance, RoomMode, RoomView, TurnInput } from '../../../acp-engines/src/role-room-model.ts'
import { AgentChatDock, type ChatPanel } from './agent-chat-dock.tsx'
import { AgentChatActivity } from './agent-chat-activity.tsx'
import type { AskView } from './acp-session-state.ts'
import { ProjectWorkflowPanel, WorkflowChecks, projectWorkflowStateLabels, type WorkflowAction } from './project-workflow-panel.tsx'
import { resolveToolModelId, toolDefaultModelId } from '../../../acp-engines/src/tool-model-view.ts'
import { RoomMembers, type MemberControls } from './room-members.tsx'
import { RoomUsageMenu } from './room-usage-menu.tsx'
import { scopeKey } from './acp-session-state.ts'
import { SmartDispatch } from './smart-dispatch.tsx'
import { RoomStepStream } from './room-step-stream.tsx'
import { DiffReviewPanel } from './diff-review-panel.tsx'
import { WorktreeReviewPanel } from './worktree-review-panel.tsx'
import { RoomDelegation } from './room-delegation.tsx'
import { clockTime, formatDuration, roomStateLabel } from './room-labels.ts'
import { roomBriefPrompt } from '../../../acp-engines/src/room-scenarios.ts'
import type { EngineProbeView } from './acp-session-panel.tsx'
import { RoomContext, RoomTrajectory, turnLabel } from './room-insights.tsx'
import { RoomExecutionOverview } from './room-execution-overview.tsx'
import { roomActivityId } from './tool-status.ts'
import { summarizeToolTitle } from './tool-title.ts'

export const RoleRoomConversation = ({ room, asks, busy, send, action, answer, connectRole, setModel, setAppearance, switchProject, metadata, continueTopic, workflowAction, recentProjects = [], engines = [], configureRole, reorder, reviewRequest }: MemberControls & {
  reviewRequest?: <T>(path: string, init?: RequestInit) => Promise<T>
  switchProject?(cwd: string): Promise<boolean>; recentProjects?: string[];
  room: RoomView; asks: AskView[]; busy: boolean; send(input: TurnInput): Promise<boolean>
  setAppearance?(value: RoomAppearance): Promise<boolean>
  metadata?(value: {name?: string; archived?: boolean; pinned?: boolean}): Promise<boolean>
  continueTopic?(value: {id: string; summary: string; name?: string}): Promise<boolean>
  workflowAction?: WorkflowAction
  engines?: EngineProbeView[]
  action(name: 'stop' | 'resume' | 'release' | 'delete'): Promise<boolean>; answer(id: string, value: string): Promise<boolean>
}) => {
  const draftKey = JSON.stringify([room.realm, room.userId, room.projectId, 'room', room.id])
  /** 工具自身配置里的当前模型；界面默认展示它，固定或残留的旧模型才标成偏离。 */
  const toolConfig = (engineId: string) => engines.find(engine => engine.id === engineId)?.configModel
  const firstScenarioTask = room.brief && !room.turns.length && !room.workflows?.length && !room.handoff
  const [text, setText, draftError] = useConversationDraft(draftKey, 'text', firstScenarioTask ? roomBriefPrompt(room.brief!) : ''), [mode, setMode] = useConversationDraft<RoomMode>(draftKey, 'mode', firstScenarioTask ? 'relay' : 'direct'), [target, setTarget] = useConversationDraft(draftKey, 'target', room.coordinatorId)
  const [inspecting, setInspecting] = useState(''), [panel, setPanel] = useConversationDraft<ChatPanel>(draftKey, 'panel', null)
  const [inspectingTool, setInspectingTool] = useState<string>()
  const inspect = (sessionId: string, toolId?: string) => { setInspectingTool(toolId); setInspecting(sessionId) }
  const [resultKey, setResultKey] = useState('')
  const [reviewing, setReviewing] = useState('')
  useEffect(() => { setReviewing('') }, [draftKey])
  const [workflowTarget, setWorkflowTarget] = useState({ id: '', request: 0 })
  const [continuing, setContinuing] = useState(false), [summary, setSummary] = useConversationDraft(draftKey, 'summary', '')
  const [appearance, changeAppearance] = useState(room.appearance ?? DEFAULT_APPEARANCE)
  const [appearanceSaved, markAppearanceSaved] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [project, setProject] = useState(room.cwd)
  const context = usePromptContext(draftKey)
  const attachments = useChatAttachments(draftKey)
  const request = useRef<{ signature: string; id: string } | null>(readDraft(draftKey, 'request', null)), sending = useRef(false), input = useRef<HTMLTextAreaElement>(null)
  const [following, setFollowing] = useState(true)
  const scroll = useChatScroll(room.revision ?? room.turns, draftKey, setFollowing), permissions = useRef<HTMLElement>(null)
  useEffect(() => { setInspecting(''); setProject(room.cwd); changeAppearance(room.appearance ?? DEFAULT_APPEARANCE); markAppearanceSaved(false); setDeleting(false) }, [room.id])
  const [view, setView] = useState<'chat' | 'trajectory' | 'context'>('chat')
  const [jump, setJump] = useState('')
  const locate = useCallback((id: string) => { setView('chat'); setPanel(null); setJump(id) }, [setPanel])
  useLayoutEffect(() => {
    if (!jump) return
    const id = jump
    setJump('')
    const element = [...(scroll.ref.current?.querySelectorAll<HTMLElement>('[data-activity-id]') ?? [])].find(el => el.dataset.activityId === id)
    for (let parent = element?.parentElement; parent && parent !== scroll.ref.current; parent = parent.parentElement) if (parent instanceof HTMLDetailsElement) parent.open = true
    element?.scrollIntoView?.({ block: 'start' }); element?.focus({ preventScroll: true })
  }, [jump])
  const showPermissions = () => { setPanel(null); permissions.current?.focus(); permissions.current?.scrollIntoView?.({ block: 'nearest' }) }
  const submit = async () => {
    if ((!text.trim() && !attachments.files.length && !context.has) || busy || room.busy || sending.current) return
    setView('chat'); sending.current = true
    const draft = text, signature = JSON.stringify([draftKey, text, mode, target, attachments.files.map(f => f.key), context.value])
    request.current = readDraft(draftKey, 'request', request.current)
    if (request.current?.signature !== signature) request.current = { signature, id: crypto.randomUUID() }
    writeDraft(draftKey, 'request', request.current)
    try {
      const id = request.current.id
      await attachments.sendWith(async files => {
        const sent = await send({ id, text, mode, ...context.value, ...(files.length ? { attachments: files } : {}), ...(mode === 'direct' ? { targetRoleId: target } : {}) })
        if (sent) { context.clear(context.value); setText(current => current === draft ? '' : current); request.current = null; writeDraft(draftKey, 'request', undefined) }
        return sent
      })
    } finally { sending.current = false }
  }
  const deleteRoom = async () => { if (await action('delete')) await removeConversationDraft(draftKey) }
  const mention = (id: string) => { setView('chat'); setMode('direct'); setTarget(id); input.current?.focus() }
  const openWorkflow = (id = '') => { setWorkflowTarget(previous => ({ id, request: previous.request + 1 })); setPanel('workflow') }
  const activeSessions = [
    ...room.roles.map(role => role.sessionId),
    ...(room.workflows ?? []).flatMap(run => [
      run.state === 'planning' ? run.plannerSessionId : undefined,
      run.state === 'reviewing' ? run.reviewSessionId : undefined,
      ...run.tasks.filter(task => task.state === 'running').map(task => task.sessionId),
    ]),
  ].filter((id): id is string => !!id)
  const permissionMember = (sessionId?: string) => {
    if (!sessionId) return undefined
    const member = room.roles.find(role => role.sessionId === sessionId)
    if (member) return member.name
    for (const run of room.workflows ?? []) {
      const task = run.tasks.find(task => task.sessionId === sessionId)
      if (task) return `${room.roles.find(role => role.id === task.roleId)?.name ?? task.roleId} · ${task.title}`
      if (run.plannerSessionId === sessionId) return `${room.roles.find(role => role.id === room.coordinatorId)?.name ?? '协调成员'} · 项目规划`
      if (run.reviewSessionId === sessionId) return `${room.roles.find(role => role.id === run.reviewerId)?.name ?? '评审成员'} · 独立评审`
      if (run.sessionHistory?.includes(sessionId)) return '项目流程 · 历史成员会话'
    }
    return undefined
  }
  const changeText = (value: string) => {
    const role = room.roles.find(r => value.startsWith(`@${r.name} `) || value.startsWith(`@${r.name}\n`))
    if (role) { mention(role.id); setText(value.slice(role.name.length + 2)) } else setText(value)
  }
  const results = (room.workflows ?? []).flatMap(run=>run.handoff ? [] : run.tasks.map(task=>({
    id:`workflow:${run.id}:${task.id}`, title:task.title, session:task.sessionId, state:projectWorkflowStateLabels[task.state],
  }))).reverse()
  const selectedResult=results.find(item=>item.id===resultKey) ?? results[0]
  const activity = useMemo(() => panel !== 'activity' ? [] : [...room.turns].reverse().flatMap(turn => turn.steps.flatMap(step => {
          const role = room.roles.find(role => role.id === step.roleId), source = { id: step.roleId, label: role?.name ?? step.roleId, engine: role?.engineId ?? '未知工具' }
          const icon = <EngineLogo engineId={source.engine} small />, stepId = roomActivityId(turn.id, step.roleId)
          return [{ id: stepId, title: step.purpose === 'summary' ? '成员汇总' : '成员回复', source, icon, detail: step.error || turn.text || '附件 / 上下文消息', state: step.state, jump: () => locate(stepId) },
            ...[...(step.tools ?? [])].reverse().map(tool => ({ id: roomActivityId(turn.id, step.roleId, tool.id), title: tool.title,
              ...summarizeToolTitle(tool.title, tool.kind), source, icon, detail: tool.result ?? (tool.exitCode !== undefined ? `退出码 ${tool.exitCode}` : ''), state: tool.status,
              jump: () => locate(roomActivityId(turn.id, step.roleId, tool.id)) }))]
        })), [panel, room.turns, room.roles, locate])
  const timeline = [...room.turns.map((turn, index) => ({ index, kind: 'turn' as const, createdAt: turn.createdAt, turn })), ...(room.workflows ?? []).map(run => ({ kind: 'workflow' as const, createdAt: run.createdAt, run }))]
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
  return <section className="lumo-role-conversation" aria-label="角色协同对话">
    <header className="lumo-chat-header"><RoomLogo appearance={room.appearance} engines={room.roles.map(r => r.engineId)} /><div><h2>{room.name}</h2><small>{room.roles.length} 位成员 · {new Set(room.roles.map(r => r.engineId)).size} 个工具{room.busy ? ' · 正在回复' : ''}</small></div>
      <nav className="lumo-room-views" aria-label="群组视图">{([['chat', '对话'], ['trajectory', '轨迹'], ['context', '上下文']] as const).map(([id, label]) =>
        <ChatButton type="button" key={id} variant="ghost" aria-pressed={view === id} onClick={() => { setPanel(null); setView(id) }}>{label}</ChatButton>)}
        <RoomUsageMenu key={draftKey} roomId={room.id} engines={engines} />
      </nav>
    </header>
    {view==='chat' && selectedResult ? <div className="lumo-room-results">
      <select value={selectedResult.id} aria-label="选择群组任务" onChange={e=>setResultKey(e.target.value)}>
        {results.map(item=><option key={item.id} value={item.id}>{item.state} · {item.title}</option>)}
      </select>
      <ChatButton type="button" variant="ghost" onClick={()=>{setReviewing('');locate(selectedResult.id)}}>定位执行</ChatButton>
      {selectedResult.session ? <ChatButton type="button" variant="ghost" onClick={()=>inspect(selectedResult.session!)}>查看会话</ChatButton> : null}
      {selectedResult.session && reviewRequest ? <ChatButton type="button" variant="ghost" onClick={()=>{setPanel(null);setReviewing(selectedResult.session!)}}>查看成果与审阅</ChatButton> : null}
    </div> : null}
    {view === 'chat' ? <RoomExecutionOverview room={room} asks={asks} toolConfig={toolConfig} locate={locate} permissions={showPermissions} /> : null}
    {draftError || context.error ? <p role="alert">{draftError || context.error}</p> : null}
    {reviewing && reviewRequest ? <div className="lumo-room-review"><ChatButton type="button" onClick={() => setReviewing('')}>关闭代码审阅</ChatButton><DiffReviewPanel key={reviewing} request={reviewRequest} initialSession={reviewing} /><WorktreeReviewPanel request={reviewRequest} session={reviewing} /></div> : null}
    {room.turns.length >= 20 && continueTopic ? <div className="lumo-conversation-handoff" role="status">此话题已有 {room.turns.length} / 24 轮，整理摘要后可继续新话题。<button type="button" disabled={busy || room.busy} onClick={() => { setContinuing(true); setPanel('settings') }}>继续新话题</button></div> : null}
    {room.error ? <p role="alert">{room.error}</p> : null}
    <div className="lumo-chat-body">
    <div className="lumo-chat-thread">
    {view === 'trajectory' ? <RoomTrajectory room={room} locate={locate} /> : view === 'context' ? <RoomContext room={room} text={text} context={context.value} attachments={attachments.files.map(item => item.file.name)} toolConfig={toolConfig} /> : null}
    <div hidden={view !== 'chat'} className="lumo-room-stream">
    <div className="lumo-role-log" role="log" aria-label="协作消息" aria-live="polite" {...scroll}>
      {room.brief ? <details className="lumo-conversation-handoff" open={!room.turns.length}><summary>协作目标与交付要求</summary><AgentMarkdown text={roomBriefPrompt(room.brief)} /></details> : null}
      {room.handoff ? <details className="lumo-conversation-handoff" open><summary>承接的话题摘要</summary><AgentMarkdown text={room.handoff.summary} /></details> : null}
      {!room.turns.length && !room.workflows?.length ? <div className="lumo-chat-empty"><RoomLogo appearance={room.appearance} engines={room.roles.map(r => r.engineId)} /><h3>和你的团队开始对话</h3><p>直接发送，或 @ 一位成员。</p></div> : null}
      {timeline.map(entry => { if (entry.kind === 'turn') { const turn = entry.turn; return <section key={`turn:${turn.id}`} data-activity-id={`turn:${turn.id}`} tabIndex={-1} className="lumo-role-round">
        <UserChatMessage text={turn.text} attachments={turn.attachments} skills={turn.skills} files={turn.files} /><small className="lumo-chat-turn-meta" title={turn.createdAt}>第 {entry.index + 1} 轮 · {turnLabel(room, turn)} · {clockTime(turn.createdAt)}{turn.state !== 'completed' ? ` · ${roomStateLabel(turn.state)}` : ''}</small>
        <RoomDelegation room={room} turn={turn} inspect={inspect} toolConfig={toolConfig} />
        {turn.steps.map(step => { const role = room.roles.find(r => r.id === step.roleId)!; const modelId = room.sessionModels?.[step.roleId]?.currentModelId ?? role.modelId, model = resolveToolModelId(toolConfig(role.engineId), modelId) ?? toolDefaultModelId(toolConfig(role.engineId))
          const started = clockTime(step.startedAt ?? turn.createdAt), duration = formatDuration(step.startedAt, step.endedAt), ended = clockTime(step.endedAt)
          return <article key={step.roleId} className={`lumo-role-reply lumo-chat-jump-target ${step.state}`} data-activity-id={roomActivityId(turn.id, step.roleId)} tabIndex={-1}>
            <header>
              <details className="lumo-reply-identity">
                <summary><strong className="lumo-engine-heading"><EngineLogo engineId={role.engineId} small /><span>{role.name}{step.purpose === 'summary' ? ' · 汇总' : ''}</span></strong><DownIcon size={13} /></summary>
                <small>{role.engineId}{model ? ` · ${model}` : ''}{started ? ` · ${started}` : ''}</small>
                {step.state === 'completed' && ended ? <small className="lumo-role-reply-meta">{ended} 完成{duration ? ` · ${duration}` : ''}</small> : null}
              </details>
              {step.state !== 'completed' || (!step.text && !step.tools?.length) ? <span className="lumo-reply-state">{roomStateLabel(step.state)}</span> : null}
            </header>
            <RoomStepStream step={step} jump={jump} cwd={room.cwd} activityId={id => roomActivityId(turn.id, step.roleId, id)} inspect={role.sessionId && room.sessionStates[role.id] !== 'missing' ? id => inspect(role.sessionId!, id) : undefined} />
            {step.error ? <p role="status">{step.error}</p> : null}
            {step.truncated ? <small>此回复已截断，完整内容请查看成员会话。</small> : null}
          </article> })}
        {turn.notices?.map((notice, index) => <p key={`notice:${index}`} role="status" className="lumo-muted">{notice}</p>)}
        {turn.error && !turn.steps.some(step => step.error === turn.error) ? <p role="status">{turn.error}</p> : null}
      </section> }
      const run = entry.run; return <section key={`workflow:${run.id}`} data-activity-id={`workflow:${run.id}`} tabIndex={-1} className="lumo-role-round" aria-label={`项目流程：${run.goal}`}>
        <UserChatMessage text={run.goal} skills={run.skills} files={run.files} />
        <ChatButton type="button" variant="ghost" data-activity-id={run.handoff ? `workflow:${run.id}:handoff` : undefined} onClick={() => openWorkflow(run.id)}>项目流程 · {projectWorkflowStateLabels[run.state]} · {run.handoff ? run.handoff.plan ? '查看项目进度' : '等待移交回执' : `${run.tasks.filter(task => task.state === 'completed').length}/${run.tasks.length}`}</ChatButton>
        {!run.handoff ? <>
        {run.tasks.map(task => { const role = room.roles.find(role => role.id === task.roleId); return <article key={task.id} data-activity-id={`workflow:${run.id}:${task.id}`} tabIndex={-1} className="lumo-role-reply"><header><strong className="lumo-engine-heading"><EngineLogo engineId={role?.engineId ?? ''} small /><span>{role?.name ?? task.roleId} · {task.title}</span></strong><small>{projectWorkflowStateLabels[task.state]}</small></header>{task.reply ? <AgentMarkdown text={task.reply} streaming={task.state === 'running'} /> : <p className="lumo-muted">{projectWorkflowStateLabels[task.state]}</p>}{task.error ? <p role="status">{task.error}</p> : null}{task.sessionId && reviewRequest ? <ChatButton type="button" onClick={() => { setPanel(null); setReviewing(task.sessionId!) }}>审阅任务代码</ChatButton> : null}</article> })}
        <WorkflowChecks run={run} />
        </> : null}
        {run.review ? <article data-activity-id={`workflow:${run.id}:review:${run.review.roleId}`} tabIndex={-1} className="lumo-role-reply"><header><strong>{room.roles.find(role => role.id === run.reviewerId)?.name ?? '独立评审'}</strong><small>{run.review.verdict === 'approved' ? '评审通过' : '需要修改'}</small></header><AgentMarkdown text={run.review.summary} /></article> : null}
        {run.error ? <p role="status">{run.error}</p> : null}
      </section> })}
    </div>
    {!following ? <button type="button" className="lumo-follow-room" title="回到最新消息" aria-label="回到最新消息" onClick={() => {
      const log = scroll.ref.current
      if (log) { log.scrollTop = log.scrollHeight; scroll.onScroll() }
    }}><DownIcon size={17} /></button> : null}
    </div>
    {room.busy && <TaskSourceConfirmation channel="acp" sessionIds={activeSessions} member={permissionMember} />}
    {asks.length ? <section ref={permissions} tabIndex={-1} aria-label="角色权限请求" className="lumo-role-permissions">{asks.map(ask => <AgentPermissionRequest key={ask.id} ask={ask} member={permissionMember(ask.source.session_ref)} disabled={busy} answer={id => void answer(ask.id, id)} />)}</section> : null}
    <ChatComposer attachments={attachments} busy={busy} running={room.busy} cwd={room.cwd} project={() => setPanel('settings')} stop={() => void action('stop')}
      sendLabel="发送协作消息" stopLabel="停止协作" inputRef={input} label="协作消息输入" value={text} onChange={changeText} maxLength={6000}
      scopePath={`/lumo/api/acp/rooms/${room.id}`} context={context.value} setContext={context.set} members={room.roles} mention={mention} send={() => void submit()}
      commands={[...chatCommands(setPanel), ...(workflowAction ? [{ name: 'workflow', label: '项目流程', run: () => openWorkflow() }] : []), { name: 'members', label: '群组成员', run: () => setPanel('members') }, { name: 'direct', label: '单人回复', run: () => setMode('direct') }, { name: 'discuss', label: '团队讨论', run: () => setMode('discuss') }, { name: 'relay', label: '角色接力', run: () => setMode('relay') }]}
      controls={<div className="lumo-room-composer-controls">
        <SmartDispatch key={'route:' + draftKey} kind="room" identity={scopeKey(room)} engines={engines} room={room}
          task={text} image={attachments.files.some(item => item.file.type.startsWith('image/'))}
          disabled={busy || room.busy || !!room.archived || attachments.sending}
          targets={room.roles.map(role => ({ id: role.id, name: role.name, role, engineId: role.engineId,
            current: role.modelId, models: room.sessionModels?.[role.id], alternatives: !!setModel }))}
          apply={async ({target, choice}) => {
            if (choice.id && !await setModel?.(target.id, choice.id)) return false
            mention(target.id)
            return true
          }} />
        <MachineHandoffLauncher key={draftKey} share={() => ({
          title: room.name, messages: room.turns.flatMap(turn => [
            { role: 'user' as const, text: turn.text },
            ...turn.steps.flatMap(step => step.state === 'completed' && step.text
              ? [{ role: 'assistant' as const, text: (room.roles.find(r => r.id === step.roleId)?.name ?? '成员') + ' · ' + step.text }] : []),
          ]),
        })} onContinue={value => setText(appendHandoff(text, value, 6000))} />
        <select aria-label="对话方式" value={mode} disabled={busy || room.busy} onChange={event => setMode(event.target.value as RoomMode)}><option value="direct">单人回复</option><option value="discuss">团队讨论</option><option value="relay">角色接力</option></select>
        {mode === 'direct' ? <select aria-label="发送给角色" value={target} disabled={busy || room.busy} onChange={event => setTarget(event.target.value)}>{room.roles.map(role => <option key={role.id} value={role.id}>{role.name}</option>)}</select> : null}</div>} />
    </div>
    <AgentChatDock panel={panel} onPanel={next => next === 'workflow' ? openWorkflow() : setPanel(next)} scopePath={`/lumo/api/acp/rooms/${room.id}`} cwd={room.cwd}
      context={context.value} setContext={context.set} disabled={busy || room.busy || attachments.sending} pending={asks.length} running={room.busy}
      workflow={workflowAction ? <ProjectWorkflowPanel key={workflowTarget.request} room={room} busy={busy} action={workflowAction} stop={() => action('stop')} inspect={setInspecting} initialGoal={text} initialSelectedId={workflowTarget.id} context={context.value} /> : undefined}
      settingsLabel="群组设置" settings={<div className="lumo-dock-settings">
      {metadata ? <ConversationManagement scopePath={`/lumo/api/acp/rooms/${room.id}`} title={room.name} nameField="name" archived={room.archived} pinned={room.pinned} disabled={busy || room.busy} save={value => void metadata(value)} remove={() => void deleteRoom()} /> : null}
      <ConversationSettingsSection title="群组外观">
        <RoomAppearanceFields value={appearance} onChange={value => { changeAppearance(value); markAppearanceSaved(false) }} engines={room.roles.map(r => r.engineId)} disabled={busy || room.busy} />
        {setAppearance ? <div className="lumo-settings-actions"><ChatButton type="button" disabled={busy || room.busy} onClick={() => { markAppearanceSaved(false); void setAppearance(appearance).then(markAppearanceSaved) }}>保存群组外观</ChatButton>{appearanceSaved ? <small role="status">已保存</small> : null}</div> : null}
      </ConversationSettingsSection>
      <ConversationSettingsSection title="工作区">
        <AgentProjectPicker value={project} onChange={setProject} recent={recentProjects} disabled={busy || room.busy} />
        {switchProject && project !== room.cwd ? <ChatButton type="button" disabled={busy || room.busy || !project.trim()} onClick={() => void switchProject(project)}>切换项目并新建群组对话</ChatButton> : null}
      </ConversationSettingsSection>
      <ConversationSettingsSection title="话题与运行">
      {continueTopic ? <div className="lumo-conversation-management"><ChatButton type="button" variant="ghost" className="lumo-settings-disclosure" aria-expanded={continuing} disabled={busy || room.busy} onClick={() => setContinuing(!continuing)}><span>继续新话题</span><DownIcon size={14} /></ChatButton>{continuing ? <><LocalHandoffPreview key={draftKey} turns={room.turns} disabled={busy || room.busy} occupied={!!summary} useText={setSummary} />
        <label>承接摘要<textarea aria-label="新话题摘要" maxLength={12000} value={summary} onChange={e => setSummary(e.target.value)} placeholder="记录已完成事项、结论与待办，带入新话题" /></label><ChatButton type="button" disabled={busy || !summary.trim()} onClick={() => { const existing = readDraft<{id: string; summary: string} | null>(draftKey, 'continuation', null); const next = existing?.summary === summary ? existing : {id: crypto.randomUUID(), summary}; writeDraft(draftKey, 'continuation', next); void continueTopic(next) }}>承接摘要并创建话题</ChatButton></> : null}</div> : null}
      {!room.busy ? <div className="lumo-settings-actions">{Object.values(room.sessionStates).includes('detached') ? <ChatButton type="button" disabled={busy} onClick={() => void action('resume')}>恢复角色会话</ChatButton> : null}{Object.values(room.sessionStates).some(state => state === 'idle' || state === 'starting') ? <ChatButton type="button" disabled={busy} onClick={() => void action('release')}>释放角色运行资源</ChatButton> : null}{!metadata ? <ChatButton type="button" disabled={busy} onClick={() => setDeleting(!deleting)}>删除房间</ChatButton> : null}{deleting && !metadata ? <ChatButton type="button" disabled={busy} onClick={() => void deleteRoom()}>确认删除房间和对话记录</ChatButton> : null}</div> : null}
      </ConversationSettingsSection>
      <AttachmentStorage />
      </div>}
      members={<RoomMembers room={room} engines={engines} busy={busy} sending={attachments.sending} workflowAction={workflowAction}
        configureRole={configureRole} connectRole={connectRole} setModel={setModel} reorder={reorder} inspect={setInspecting}
        mention={id => { setPanel(null); mention(id) }} review={reviewRequest ? id => { setPanel(null); setReviewing(id) } : undefined} />}
      remote={<ChatRemoteExecution scope={{kind: 'room', id: room.id, realm: room.realm, userId: room.userId, ...(room.projectId ? {projectId: room.projectId} : {})}} scopePath={`/lumo/api/acp/rooms/${room.id}`} initialTask={text || room.turns.at(-1)?.text || ''} roles={room.roles} selectedRoleId={target} disabled={busy} />}
      activity={<AgentChatActivity key={draftKey} running={room.busy} pending={asks.length} onPermissions={showPermissions}
        entries={activity} />} />
    </div>
    {inspecting ? <aside className="lumo-member-session" aria-label="成员执行详情" onKeyDown={e => { if (e.key === 'Escape' && !e.defaultPrevented) { e.stopPropagation(); inspect('') } }}><button type="button" className="lumo-chat-icon-button" aria-label="关闭成员详情" title="关闭成员详情" onClick={() => inspect('')}><CloseIcon size={16} /></button><AcpSessionPanel key={JSON.stringify([inspecting, inspectingTool])} initialSessionId={inspecting} initialToolCallId={inspectingTool} readOnly /></aside> : null}
  </section>
}
