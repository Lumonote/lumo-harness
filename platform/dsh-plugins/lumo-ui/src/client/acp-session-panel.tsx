import { canWriteSession } from './acp-session-state.ts'
import { appendHandoff } from './handoff-context.ts'
import { MachineHandoffLauncher } from './machine-handoff-launcher.tsx'
import { ChatComposer, chatCommands } from './chat-composer.tsx'
import { ChatTerminalButton } from './chat-terminal-button.tsx'
import { ChatButton } from './chat-button.tsx'
import { AgentPermissionRequest } from './agent-permission-request.tsx'
import { TaskSourceConfirmation } from './task-source-confirmation.tsx'
import { ChatRemoteExecution } from './chat-remote-execution.tsx'
import { useConversationDraft } from './conversation-drafts.ts'
import { ConversationManagement, AttachmentStorage, ConversationSettingsSection } from './conversation-management.tsx'
import { AgentToolGroup, AgentPlan } from './agent-execution-content.tsx'
import { clockTime } from './room-labels.ts'
import { summarizeToolTitle } from './tool-title.ts'
import { usePromptContext } from './agent-composer-input.tsx'
import { RefreshIcon, DownIcon } from './chat-icons.tsx'
import { AgentChatDock, type ChatPanel } from './agent-chat-dock.tsx'
import { AgentChatActivity } from './agent-chat-activity.tsx'
import { AgentProjectPicker } from './agent-project-picker.tsx'
import { useChatAttachments } from './chat-attachments.tsx'
/**
 * ACP 引擎会话面板（P1）：选择引擎（Claude Code / Codex / Gemini CLI …）→ 在工作区里开会话 → 流式显示回复与工具调用，
 * 权限请求就地按 P0-1 Ask 的选项作答。独立组件文件，index.tsx 只挂一行。
 *
 * 后端：/lumo/api/acp/*（dsh-plugins/acp-engines/src/routes.ts）。
 * 开关：localStorage `lumo.acpEngines = 'off'`（或 URL `?acp=off`）隐藏本面板；服务端 LUMO_ACP_ENGINES=off 时接口回 501，面板显示说明。
 */
import { createPortal } from 'react-dom'
import { AgentMarkdown, AgentThought, UserChatMessage } from './agent-chat-message.tsx'
import { useTranscriptWindow } from './acp-transcript-window.tsx'
import { AgentModelSelect } from './agent-model-select.tsx'
import { SessionLaunch } from './session-launch.tsx'
import { SmartDispatch } from './smart-dispatch.tsx'
import type { SessionModels } from '../../../acp-engines/src/session-models.ts'
import { EngineModelPicker } from './engine-model-picker.tsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { LocalHandoffPreview } from './local-handoff-preview.tsx'
import { AgentExecutionSummary, useSessionFilters } from './agent-execution-summary.tsx'
import { Section } from './surface-shell.tsx'
import { useAcpSession } from './use-acp-session.ts'
import { acpCall, scopeKey, type TranscriptItem } from './acp-session-state.ts'
import { openAgentRoom } from './agent-navigation.ts'
import { EngineLogo } from './engine-logo.tsx'
import { resolveToolModelId, toolDefaultModelId, toolModelDrifted, toolModelOption, toolModelSource, type ToolConfigModelLike } from '../../../acp-engines/src/tool-model-view.ts'
export { reduceTranscript, type TranscriptItem } from './acp-session-state.ts'

export const ACP_FLAG = 'lumo.acpEngines'
export const ACP_ENGINE_PREF = 'lumo.acpEngine'
const DESKTOP_PENDING = 'lumo.acpPending'
const DESKTOP_EVENT = 'lumo:acp-open'

export function acpPanelEnabled(): boolean {
  try {
    if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('acp') === 'off') return false
    if (typeof localStorage !== 'undefined' && localStorage.getItem(ACP_FLAG) === 'off') return false
  } catch { /* 读不到存储用默认 */ }
  return true
}

export interface EngineProbeView { adapterCapabilities?: import('../../../../shared/seam-contracts/adapter-manifest.ts').AdapterManifest['capabilities']; id: string; label: string; protocol: string; available: boolean; reason?: string; authHint?: string; launchKind?: 'installed' | 'on-demand'; homepage?: string; integration?: 'native' | 'community-adapter'
  managedInstall?: boolean
  /** 工具自身配置（cc-switch 等切换工具写入）声明的当前模型；只读，用于解释工具实际会用哪个模型 */
  configModel?: ToolConfigModelLike }
export function AcpEngineSelect({ engines, value, onChange, disabled }: { engines: EngineProbeView[]; value: string; onChange: (id: string) => void; disabled?: boolean }) {
  return <label className="lumo-acp-engine-select">
    <span className="lumo-engine-heading"><EngineLogo engineId={value} small /><span>执行工具</span></span>
    <select value={value} disabled={disabled} onChange={e => onChange(e.target.value)} aria-label="选择 Agent 引擎">
      {!engines.some(e => e.id === value && e.available) ? <option value={value} disabled>{engines.find(e => e.id === value)?.label ?? value}（未就绪）</option> : null}
      {engines.filter(e => e.available).map(e => <option key={e.id} value={e.id}>{e.label}</option>)}
    </select>
  </label>
}

function lastUserRequest(items: TranscriptItem[]) {
  for (let i = items.length - 1; i >= 0; --i) {
    const item = items[i]!
    if (item.kind === 'text' && item.role === 'user') return item.text
  }
  return ''
}

export function AcpSessionSection() {
  // key 来自 ACP BFF 解析的身份，与本地部署固定身份保持一致；复用面板现有列表刷新。
  const [identityKey, setIdentityKey] = useState('unresolved')
  return acpPanelEnabled() ? <Section title="引擎会话" meta="ACP 编码助手"><AcpSessionPanel key={identityKey} identityKey={identityKey} onIdentity={setIdentityKey} /></Section> : null
}

export function AcpSessionPanel({ defaultCwd = '', identityKey = 'local', onIdentity, initialEngineId, initialModelId, initialSessionId, initialToolCallId, readOnly = false, historyTarget, workspace = false, hideHistory = false, onSessions, onSelection }: { initialToolCallId?: string | undefined; workspace?: boolean; hideHistory?: boolean; onSessions?(sessions: import('./acp-session-state.ts').SessionView[]): void; onSelection?(id: string): void; historyTarget?: HTMLElement | null; defaultCwd?: string; identityKey?: string; onIdentity?: (key: string) => void; initialEngineId?: string | undefined; initialModelId?: string | undefined; initialSessionId?: string | undefined; readOnly?: boolean }) {
  const [engines, setEngines] = useState<EngineProbeView[]>([])
  const [engineId, setEngineId] = useState<string>(() => { try { return initialEngineId ?? localStorage.getItem(ACP_ENGINE_PREF) ?? 'claude-code' } catch { return 'claude-code' } })
  const [cwd, setCwd] = useState(defaultCwd)
  const [modelId, setModelId] = useState(initialModelId)
  const [catalog, updateCatalog] = useState<{ scope: string; models: SessionModels }>()
  const [plan, setPlan] = useState<{ identity: string; task: string }>()
  const [unavailable, setUnavailable] = useState<string>()
  const { historyEvents, sessions, session, draftKey, draftError, hasMore, loadEarlier, metadata, continueSession, items, asks, text, setText, running, busy, ready, resolvedIdentity, error, setError, connection, refresh, start: create, attach, clear, action, answer, setModel } = useAcpSession(identityKey, onIdentity)
  useEffect(() => { if (session) setCwd(session.cwd) }, [session?.id, session?.cwd])
  const catalogScope = JSON.stringify([resolvedIdentity, engineId, cwd])
  const rememberModels = useCallback((models: SessionModels | undefined) =>
    updateCatalog(models ? { scope: catalogScope, models } : undefined), [catalogScope])
  const launchTask = plan && plan.identity === resolvedIdentity ? plan.task : ''
  useEffect(() => { if (session || (plan && plan.identity !== resolvedIdentity)) setPlan(undefined) }, [session, plan, resolvedIdentity])
  const [panel, setPanel] = useConversationDraft<ChatPanel>(draftKey, 'panel', null)
  const [continuing, setContinuing] = useState(false)
  const [handoffSummary, setHandoffSummary] = useConversationDraft(draftKey, 'summary', '')
  const [handoffEngine, setHandoffEngine] = useConversationDraft(draftKey, 'handoffEngine', session?.engineId ?? engineId)
  useEffect(() => { if (ready) onSessions?.(sessions) }, [sessions, ready, onSessions])
  useEffect(() => { onSelection?.(session?.id ?? '') }, [session?.id, onSelection])
  useEffect(() => {
    const controller = new AbortController()
    // 工具当前模型来自工具自己的配置文件，切换工具后必须重新读取；窗口聚焦时刷新一次。
    const load = () => acpCall<{ engines: EngineProbeView[] }>('/lumo/api/acp/engines', { signal: controller.signal }).then(r => {
      if (!Array.isArray(r?.engines)) throw new Error('引擎列表响应无效')
      if (!controller.signal.aborted) { setEngines(r.engines); setUnavailable(undefined) }
    }).catch(e => { if (!controller.signal.aborted) setUnavailable(e instanceof Error ? e.message : String(e)) })
    void load()
    const focus = () => { if (!document.hidden) void load() }
    window.addEventListener('focus', focus)
    return () => { controller.abort(); window.removeEventListener('focus', focus) }
  }, [identityKey])
  const attached = useRef('')
  useEffect(() => {
    if (!ready || !initialSessionId || attached.current === initialSessionId) return
    const entry = sessions.find(s => s.id === initialSessionId && s.state !== 'starting')
    if (entry) { attached.current = initialSessionId; void attach(entry) }
  }, [ready, initialSessionId, sessions, attach, readOnly])
  const choose = (id: string) => { clear(); setEngineId(id); setModelId(undefined); try { localStorage.setItem(ACP_ENGINE_PREF, id) } catch { /* 偏好可缺省 */ } }
  const start = useCallback((engine = engineId, dir = cwd) => create(engine, dir, engine === engineId ? modelId : undefined), [create, engineId, cwd, modelId])
  const startRef = useRef(start); startRef.current = start
  const sessionRef = useRef(session); sessionRef.current = session
  useEffect(() => {
    if (!ready || readOnly) return
    const take = (detail: unknown) => {
      const d = detail as { engineId?: unknown; cwd?: unknown; at?: unknown } | null
      if (!d || typeof d.engineId !== 'string' || typeof d.cwd !== 'string') return
      if (typeof d.at === 'number' && Date.now() - d.at > 5 * 60_000) return
      try { sessionStorage.removeItem(DESKTOP_PENDING) } catch { /* 可缺省 */ }
      if (sessionRef.current) { setError('已有连接的引擎会话，请先断开查看或结束会话'); return }
      const pending = startRef.current(d.engineId, d.cwd)
      if (pending) { setEngineId(d.engineId); setCwd(d.cwd); void pending }
    }
    try { const raw = sessionStorage.getItem(DESKTOP_PENDING); if (raw) take(JSON.parse(raw)) } catch { /* 可缺省 */ }
    const onOpen = (e: Event) => take((e as CustomEvent).detail)
    window.addEventListener(DESKTOP_EVENT, onOpen)
    return () => window.removeEventListener(DESKTOP_EVENT, onOpen)
  }, [ready, readOnly, setError])
  const context = usePromptContext(draftKey)
  const attachments = useChatAttachments(draftKey)
  const send = () => attachments.sendWith(async files => {
    const ok = await action('prompt', session, files, context.value)
    if (ok) context.clear(context.value)
    return ok
  })
  const switchProject = () => {
    if (!session || running || busy || !cwd.trim() || cwd === session.cwd) return
    const engine = session.engineId, model = session.modelId
    clear(); setEngineId(engine); setModelId(model); setPanel(null); void create(engine, cwd, model)
  }
  const cancel = () => action('cancel')
  const close = () => action('release')

  const permissions = useRef<HTMLDivElement>(null)
  const { blocks, scroll, focus, locate: jump, controls, start: firstBlock, showFirst } = useTranscriptWindow(items, draftKey)
  const initialToolIndex = session?.id === initialSessionId && initialToolCallId ? items.findIndex(item => item.kind === 'tool' && item.toolCallId === initialToolCallId) : -1
  useEffect(() => {
    if (initialToolIndex >= 0 && session) jump(initialToolIndex)
  }, [initialToolIndex, initialToolCallId, session?.id])
  const locate = useCallback((index: number) => { setPanel(null); jump(index) }, [jump, setPanel])
  const activity = useMemo(() => panel !== 'activity' ? [] : items.flatMap((item, index) => item.kind === 'plan' || item.kind === 'text' && item.role !== 'user' ? [] : [{
          id: String(index), title: item.kind === 'tool' ? item.title : item.kind === 'notice' ? '会话事件' : '用户消息',
          ...(item.kind === 'tool' ? summarizeToolTitle(item.title, item.toolKind) : {}),
          detail: item.kind === 'tool' ? '' : item.text || '附件 / 上下文消息',
          state: item.kind === 'tool' ? item.status : item.kind === 'notice' ? '事件' : '已发送', jump: () => locate(index),
        }]).reverse(), [panel, items, locate])
  const sessionWindow = useSessionFilters(sessions, identityKey, session?.id)
  if (unavailable) return <div className="lumo-workspace-note" role="status">ACP 引擎会话不可用：{unavailable}</div>
  const current = engines.find(e => e.id === engineId)
  const locked = readOnly || !!session?.room
  const writable = session && !readOnly && canWriteSession(session)
  const toolConfig = (id?: string) => engines.find(e => e.id === id)?.configModel
  /** 展示用模型：会话/固定的 id 先解析成具体模型，没有就退回工具自己的当前模型。 */
  const modelText = (id?: string, engine?: string) => resolveToolModelId(toolConfig(engine), id) ?? toolDefaultModelId(toolConfig(engine)) ?? '工具默认模型'
  const sessionConfig = toolConfig(session?.engineId)
  const sessionModelId = session?.models?.currentModelId ?? session?.modelId
  const sessionToolModel = toolDefaultModelId(sessionConfig)
  const sessionDrift = toolModelDrifted(sessionConfig, sessionModelId)
  const sessionToolOption = toolModelOption(sessionConfig, session?.models?.availableModels.map(model => model.id) ?? [])
  const history = !readOnly && !hideHistory && <div className="lumo-acp-sessions" aria-label="已有引擎会话">
    <div className="lumo-chat-history-actions"><button type="button" className="lumo-chat-icon-button" aria-label="刷新会话" title="刷新会话" onClick={() => void refresh()}><RefreshIcon size={16} /></button>{session ? <button type="button" onClick={clear}>断开查看</button> : null}</div>
    {!sessions.length ? <p className="lumo-muted">暂无独立会话</p> : null}
    {sessionWindow.controls}
    {sessionWindow.entries.map(entry => <div key={entry.id} className="lumo-chat-session-entry" aria-current={entry.id === session?.id ? 'page' : undefined}>
      <EngineLogo engineId={entry.engineId} small /><div><strong>{entry.title ?? entry.engineId}</strong><small>{modelText(entry.modelId, entry.engineId)}{entry.modelId && toolModelDrifted(toolConfig(entry.engineId), entry.modelId) ? `（工具当前 ${toolDefaultModelId(toolConfig(entry.engineId))}）` : ''} · {entry.state === 'detached' ? '可恢复' : entry.state === 'running' ? '运行中' : entry.state === 'starting' ? '连接中' : '空闲'}</small>
      {entry.room ? <button type="button" onClick={() => openAgentRoom(entry.room!.id, scopeKey(entry))}>进入群组 · {entry.room.name}</button> : <button type="button" disabled={entry.id === session?.id || entry.state === 'starting'} onClick={() => { setPanel(null); void attach(entry) }}>{entry.state === 'detached' ? '恢复会话' : '连接会话'}</button>}
      {!entry.room ? <details><summary>管理会话</summary><small>{entry.cwd}</small>{entry.state === 'running' ? <button type="button" onClick={() => void action('cancel', entry)}>停止回合</button> : null}<button type="button" onClick={() => void action('release', entry)}>释放运行资源</button></details> : null}</div>
    </div>)}
  </div>
  const sessionHistory = !readOnly && !hideHistory ? historyTarget ? createPortal(history, historyTarget) : <details className="lumo-acp-history-fallback"><summary>会话记录</summary>{history}</details> : null
  const notices = <>
    {connection ? <div role="status">{connection}</div> : null}
    {current && !current.available ? <small role="note">{current.reason}{current.authHint ? ` · ${current.authHint}` : ''}</small> : null}
    {draftError || context.error || session?.storageError ? <div role="alert">{draftError || context.error || session?.storageError}</div> : null}
    {error ? <div role="alert" className="lumo-acp-error">{error}</div> : null}
  </>
  if (!session && !readOnly) return <SessionLaunch inline={workspace}
    engineId={engineId} engineLabel={current?.label} cwd={cwd} setCwd={setCwd} recent={sessions.map(s => s.cwd)}
    busy={busy || attachments.sending} preferChat={!!(initialEngineId || initialSessionId || initialModelId)}
    chatEngine={<AcpEngineSelect engines={engines} value={engineId} onChange={choose} disabled={busy} />}
    chatModel={<EngineModelPicker key={catalogScope} onModels={rememberModels} engineId={engineId} identity={resolvedIdentity ?? identityKey} available={!!current?.available} configModel={current?.configModel} cwd={cwd} setCwd={setCwd} hideWorkspace modelId={modelId} setModelId={setModelId} disabled={!ready || !resolvedIdentity || busy || attachments.sending} label="新会话模型" />}>
      {notices}
      {launchTask && <label>待带入的任务草稿<textarea rows={2} value={launchTask} maxLength={6000} disabled={busy}
        onChange={event => setPlan({ identity: resolvedIdentity!, task: event.target.value })} /></label>}
      <footer>
        <SmartDispatch kind="launch" key={catalogScope} identity={resolvedIdentity ?? ''} task={launchTask} engines={engines}
          disabled={!ready || busy || attachments.sending} targets={engines.map(engine => {
            const models = engine.id === engineId && catalog?.scope === catalogScope ? catalog.models : undefined
            return { id: engine.id, engineId: engine.id, name: engine.label, current: engine.id === engineId ? modelId : undefined,
              models: models && modelId ? { ...models, currentModelId: modelId } : models, alternatives: true }
          })} apply={({target, choice}, task) => {
            if (!resolvedIdentity) return false
            if (target.engineId !== engineId) choose(target.engineId)
            if (choice.id) setModelId(choice.id)
            setPlan({ identity: resolvedIdentity, task })
            return true
          }} />
        <small>{modelId ? `初始模型：${modelId}` : !cwd.trim() ? '请选择项目文件夹' : null}</small>
        <ChatButton type="button" variant="primary" onClick={() => void create(engineId, cwd, modelId, launchTask)} disabled={!ready || busy || !current?.available || cwd.trim() === ''}>{busy ? '正在连接…' : '开始会话'}</ChatButton>
      </footer>
      {sessionHistory}
  </SessionLaunch>
  const settings = session ? <div className="lumo-dock-settings">
      <ConversationManagement scopePath={`/lumo/api/acp/sessions/${session.id}`} title={session.title ?? session.engineId} archived={session.archived} pinned={session.pinned} disabled={busy || running || locked} save={value => void metadata(value)} remove={() => void action('delete')} />
      <ConversationSettingsSection title="工具与模型">
        <div className="lumo-settings-engine"><EngineLogo engineId={session.engineId} small /><strong>{engines.find(e => e.id === session.engineId)?.label ?? session.engineId}</strong><small>{session.historyOnly ? '待恢复' : running ? '运行中' : '已连接'}</small></div>
        <AgentModelSelect models={session.models} disabled={!writable || running || busy} label="会话模型" onChange={id => void setModel(id)} />
        {sessionConfig ? <details className="lumo-model-help"><summary>工具当前模型：<code>{sessionToolModel}</code>{sessionDrift ? ` · 本会话仍在用 ${resolveToolModelId(sessionConfig, sessionModelId)}` : ''}</summary><small>{toolModelSource(sessionConfig)}</small></details> : null}
        {sessionDrift ? sessionToolOption ? <ChatButton type="button" disabled={!writable || running || busy} onClick={() => void setModel(sessionToolOption)}>切换到工具当前模型</ChatButton> : <small>工具当前模型不在此会话可切换的列表里，重连会话后才会生效。</small> : null}
        {session.modes ? <label>运行模式<select aria-label="引擎运行模式" value={session.modes.currentModeId} disabled={locked || running || busy || session.historyOnly} onChange={e => { void acpCall(`/lumo/api/acp/sessions/${session.id}/mode`, { method: 'POST', body: JSON.stringify({ modeId: e.target.value }) }).catch(e => setError(String(e))) }}>{session.modes.availableModes.map(mode => <option key={mode.id} value={mode.id}>{mode.name}</option>)}</select></label> : null}
      </ConversationSettingsSection>
      <ConversationSettingsSection title="工作区">
        <AgentProjectPicker value={cwd} onChange={setCwd} recent={sessions.map(s => s.cwd)} disabled={locked || busy || running || attachments.sending} />
        {cwd !== session.cwd ? <ChatButton type="button" disabled={locked || busy || running || attachments.sending || !cwd.trim()} onClick={switchProject}>切换项目并新建会话</ChatButton> : null}
      </ConversationSettingsSection>
      {!locked ? <ConversationSettingsSection title="话题与运行">
        <div className="lumo-conversation-management"><ChatButton type="button" variant="ghost" className="lumo-settings-disclosure" aria-expanded={continuing} disabled={busy || running} onClick={() => setContinuing(!continuing)}><span>继续新话题</span><DownIcon size={14} /></ChatButton>{continuing ? <><label>新话题工具<select aria-label="新话题工具" value={handoffEngine} onChange={e => setHandoffEngine(e.target.value)}>{engines.map(engine => <option key={engine.id} value={engine.id} disabled={!engine.available}>{engine.label}</option>)}</select></label><LocalHandoffPreview key={draftKey} items={items} disabled={busy || running} occupied={!!handoffSummary} useText={setHandoffSummary} />
          <label>承接摘要<textarea aria-label="新话题摘要" maxLength={32000} value={handoffSummary} onChange={e => setHandoffSummary(e.target.value)} placeholder="记录已完成事项、结论与待办，带入新话题" /></label><ChatButton type="button" disabled={busy || running || !handoffSummary.trim()} onClick={() => void continueSession(handoffSummary, handoffEngine)}>承接摘要并创建话题</ChatButton></> : null}</div>
        <div className="lumo-settings-actions">{session.historyOnly ? <ChatButton type="button" disabled={busy} onClick={() => void action('resume')}>恢复运行</ChatButton> : <ChatButton type="button" disabled={busy || running} onClick={() => void close()}>释放运行资源</ChatButton>}<ChatButton type="button" onClick={clear}>断开查看</ChatButton></div>
      </ConversationSettingsSection> : null}
      <AttachmentStorage />
  </div> : null
  return <div className="lumo-acp-panel lumo-acp-chat">
    {!readOnly && session ? <header className="lumo-chat-header"><EngineLogo engineId={session.engineId} /><div><h2>{session.title ?? engines.find(e => e.id === session.engineId)?.label ?? '独立会话'}</h2><small>{session.cwd}</small></div>
      {!workspace && writable ? <ChatTerminalButton key={session.id} cwd={session.cwd} engineIds={[session.engineId]} /> : null}
    </header> : <p className="lumo-muted">成员执行详情 · 可在群组中发送消息、停止任务和调整模型。</p>}
    {sessionHistory}
    {readOnly && !session && !busy && ready ? <button type="button" onClick={() => { attached.current = ''; void refresh() }}>重新连接成员详情</button> : null}
    {notices}
    <div className="lumo-chat-body"><div className="lumo-chat-thread">
    {controls}
    <div className="lumo-acp-transcript" role="log" aria-live="polite" {...scroll}>
      {session?.handoff ? <details className="lumo-conversation-handoff" open><summary>承接的话题摘要</summary><AgentMarkdown text={session.handoff.summary} /></details> : null}
      {hasMore && !firstBlock ? <button type="button" onClick={async () => { if (await loadEarlier()) showFirst() }}>加载更早消息</button> : null}
      {session && !items.length ? <div className="lumo-chat-empty"><EngineLogo engineId={session.engineId} /><h3>开始对话</h3>{writable ? <p>在下方输入消息。</p> : null}</div> : null}
      {blocks.map(block => block.kind === 'tools'
        ? <AgentToolGroup key={`tools:${block.indices[0]}`} items={block.items} indices={block.indices} focus={focus} />
        : <div key={block.index} data-activity-index={block.index} tabIndex={-1} className="lumo-chat-jump-target">{block.item.kind === 'text'
          ? block.item.role === 'user' ? <UserChatMessage text={block.item.text} attachments={block.item.attachments} skills={block.item.skills} files={block.item.files} /> : block.item.role === 'thought' ? <AgentThought text={block.item.text} /> : <article className="lumo-role-reply"><header><strong className="lumo-engine-heading"><EngineLogo engineId={session?.engineId ?? engineId} small /><span>{engines.find(e => e.id === (session?.engineId ?? engineId))?.label ?? session?.engineId ?? engineId}</span></strong><small>{[modelText(sessionModelId, session?.engineId), clockTime(block.item.at)].filter(Boolean).join(' · ')}</small></header><AgentMarkdown text={block.item.text} streaming={running && block.index === items.length - 1} /></article>
          : block.item.kind === 'plan' ? <AgentPlan entries={block.item.entries} /> : block.item.kind === 'notice' ? <div className="lumo-acp-notice">{block.item.text}</div> : null}</div>)}
    </div>
    {!locked && running && session?.state === 'running' && <TaskSourceConfirmation channel="acp" sessionIds={[session.id]} />}
    {!locked && asks.length > 0 ? <div ref={permissions} tabIndex={-1} className="lumo-role-permissions" role="group" aria-label="待确认的权限请求">
      {asks.map(ask => <AgentPermissionRequest key={ask.id} ask={ask} disabled={busy} answer={id => void answer(ask, id)} />)}
    </div> : null}
    {session && writable ? <ChatComposer attachments={attachments} busy={busy} running={running} cwd={session.cwd}
      project={() => { setCwd(session.cwd); setPanel('settings') }} stop={() => void cancel()} controls={<>
        <SmartDispatch kind="session" key={'route:' + draftKey} identity={scopeKey(session)} task={text}
          engines={engines} disabled={busy || running || attachments.sending} image={attachments.files.some(item => item.file.type.startsWith('image/'))}
          targets={engines.map(engine => engine.id === session.engineId
            ? { id: engine.id, name: engine.label, engineId: engine.id, models: session.models, current: sessionModelId, alternatives: true }
            : { id: engine.id, name: engine.label, engineId: engine.id, continuation: true })}
          apply={async ({target, choice}) => {
            if (target.continuation) {
              setHandoffEngine(target.engineId); setContinuing(true); setPanel('settings')
              return true
            }
            return choice.id ? await setModel(choice.id) === true : true
          }} />
        <MachineHandoffLauncher key={draftKey} share={() => ({
          title: session.title || session.engineId, partial: hasMore || !!session.historyIncomplete,
          messages: items.flatMap(item => item.kind === 'text' && item.role !== 'thought'
            ? [{ role: item.role === 'agent' ? 'assistant' as const : 'user' as const, text: item.text }] : []),
        })} onContinue={value => setText(appendHandoff(text, value))} />
        {session.models?.availableModels.length
        ? <AgentModelSelect models={session.models} compact disabled={busy || running} label="对话模型" onChange={id => void setModel(id)} />
        : <ChatButton type="button" variant="ghost" aria-label="选择对话模型" onClick={() => setPanel('settings')}>{modelText(sessionModelId, session.engineId)} ▾</ChatButton>}</>}
      label="发送给引擎" value={text} onChange={setText} scopePath={`/lumo/api/acp/sessions/${session.id}`}
      context={context.value} setContext={context.set} engineCommands={session.commands} send={() => void send()} commands={chatCommands(setPanel)} /> : session && !locked && session.historyOnly && !session.archived ?
      <div className="lumo-history-actions"><span>此工具无法直接恢复原会话</span>
        <ChatButton type="button" disabled={busy} onClick={() => { setContinuing(true); setHandoffEngine(session.engineId); setPanel('settings') }}>用摘要继续新话题</ChatButton>
      </div> : null}
    </div>
    {!readOnly && session ? <AgentChatDock key={`${identityKey}:${session.id}`} panel={panel} onPanel={value => { if (value === 'settings') setCwd(session.cwd); setPanel(value) }}
      scopePath={`/lumo/api/acp/sessions/${session.id}`} cwd={session.cwd} context={context.value} setContext={context.set}
      disabled={locked || running || busy || attachments.sending} pending={asks.length} running={running} settingsLabel="会话设置" settings={settings}
      remote={<ChatRemoteExecution scope={{kind: 'session', id: session.id, realm: session.realm, userId: session.userId, ...(session.projectId ? {projectId: session.projectId} : {})}} scopePath={`/lumo/api/acp/sessions/${session.id}`} initialTask={text || (panel === 'remote' ? lastUserRequest(items) : '')} disabled={locked || busy} />}
      activity={<><AgentExecutionSummary session={session} events={historyEvents} items={items} partial={hasMore || !!session.historyIncomplete} running={running} locate={locate} />
        <AgentChatActivity running={running} pending={asks.length} onPermissions={() => { setPanel(null); permissions.current?.focus(); permissions.current?.scrollIntoView?.({ block: 'nearest' }) }}
        entries={activity} /></>} /> : null}
    </div>
  </div>
}
