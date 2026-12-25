import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { AgentOpenModePicker, type AgentOpenMode } from './agent-open-mode.tsx'
import { AgentProjectPicker } from './agent-project-picker.tsx'
import { ChatButton } from './chat-button.tsx'
import { useChatTerminal } from './chat-terminal.ts'
import './session-launch.css'

const modeKey = 'lumo.agentOpenMode'
const toolKey = 'lumo.terminalTool'
const shell = 'local-shell'
function preference(key: string) {
  try { return localStorage.getItem(key) } catch { return null }
}
function remember(key: string, value: string) {
  try { localStorage.setItem(key, value) } catch { /* Storage is optional. */ }
}

type Props = {
  engineId: string; engineLabel?: string | undefined; cwd: string; setCwd(value: string): void; recent: string[]
  busy: boolean; preferChat: boolean; inline?: boolean
  chatEngine: ReactNode; chatModel: ReactNode; children: ReactNode
}

export function SessionLaunch({ inline = true, engineId, engineLabel, cwd, setCwd, recent, busy, preferChat, chatEngine, chatModel, children }: Props) {
  const terminal = useChatTerminal()
  const [mode, setMode] = useState<AgentOpenMode>(() => !preferChat && preference(modeKey) === 'terminal' ? 'terminal' : 'chat')
  const native = mode === 'terminal' && !!terminal
  const [choice, setChoice] = useState(() => mode === 'terminal' ? preference(toolKey) : null)
  const [tools, setTools] = useState<{ id: string; label: string }[]>()
  const [revision, setRevision] = useState(0)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [opening, setOpening] = useState(false)
  const launch = useRef<AbortController | undefined>(undefined)

  useEffect(() => {
    if (!native) return
    let active = true
    setTools(undefined)
    setLoadError('')
    void terminal.tools().then(list => {
      if (active) setTools(list)
    }).catch(reason => {
      if (active) { setTools([]); setLoadError(reason instanceof Error ? reason.message : '读取命令行工具失败') }
    })
    return () => { active = false }
  }, [native, terminal, revision])
  useLayoutEffect(() => () => {
    launch.current?.abort()
    launch.current = undefined
  }, [terminal])

  useEffect(() => { if (mode === 'chat') setChoice(null) }, [engineId])
  const changeMode = (next: AgentOpenMode) => {
    setMode(next)
    remember(modeKey, next)
    setError('')
  }
  const preferred = choice ?? (engineId === 'codex-acp' ? 'codex' : engineId)
  // When a CLI is missing, require a new choice instead of running a different agent.
  const selected = preferred === shell || tools?.some(t => t.id === preferred) ? preferred : ''
  const open = async () => {
    if (!native || !selected || !cwd.trim() || launch.current) return
    const request = new AbortController()
    launch.current = request
    setOpening(true)
    setError('')
    try {
      await terminal.open({
        presentation: inline ? 'primary' : 'split', cwd, engineId: selected === shell ? undefined : selected, signal: request.signal,
        label: preview.label,
      })
      if (!request.signal.aborted) {
        remember(toolKey, selected)
        // The workspace switcher restores this form beneath the live CLI.
        if (inline) setMode('chat')
      }
    } catch (reason) {
      if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : '打开终端失败')
    } finally {
      if (launch.current === request) { launch.current = undefined; setOpening(false) }
    }
  }
  const locked = busy || opening
  const chatAgent = { id: engineId, label: engineLabel || engineId }
  const preview = selected === shell ? { id: shell, label: 'Shell' } : tools?.find(t => t.id === selected) ?? chatAgent
  return <div className="lumo-acp-panel lumo-session-launch">
    <section aria-label="独立会话" className="lumo-acp-toolbar">
      <header><h2>{terminal ? '智能体打开方式' : '新建对话'}</h2></header>
      {terminal ? <AgentOpenModePicker value={mode} onChange={changeMode} disabled={locked} agent={chatAgent} terminalAgent={preview} /> : null}
      <div className="lumo-launch-fields">
        {native ? <label className="lumo-acp-engine-select">
          <span className="lumo-engine-heading">命令行工具</span>
          <select aria-label="命令行工具" disabled={locked} value={selected} onChange={e => { setChoice(e.target.value); setError('') }}>
            {!selected ? <option value="" disabled>{tools ? '选择本机 CLI 或 Shell' : '正在读取…'}</option> : null}
            {tools?.map(tool => <option key={tool.id} value={tool.id}>{tool.label}</option>)}
            <option value={shell}>本机 Shell</option>
          </select>
        </label> : chatEngine}
        <AgentProjectPicker value={cwd} onChange={value => { setError(''); setCwd(value) }} recent={recent} disabled={locked} />
        {native ? null : chatModel}
      </div>
      {native ? <>
        {loadError || tools?.length === 0 ? <div className="lumo-launch-retry">
          <small role="status">{loadError || '未检测到可交互的 CLI，可先打开本机 Shell。'}</small>
          <ChatButton type="button" disabled={locked} onClick={() => setRevision(n => n + 1)}>重新检测</ChatButton>
        </div> : null}
        {error ? <div className="lumo-acp-error" role="alert">{error}</div> : null}
        <footer>
          <small>{!cwd.trim() ? '请选择项目文件夹' : selected === shell ? '在项目目录打开 Shell' : '模型和权限由 CLI 管理'}</small>
          <ChatButton type="button" variant="primary" disabled={locked || !selected || !cwd.trim()} onClick={() => void open()}>{opening ? '正在启动…' : '打开终端'}</ChatButton>
        </footer>
      </> : children}
    </section>
  </div>
}
