import { useId } from 'react'
import { CloseIcon, AddIcon } from './chat-icons.tsx'
import { EngineLogo } from './engine-logo.tsx'
import { ENGINE_LOGOS } from './engine-logo-assets.ts'
import './agent-open-mode.css'

export type AgentOpenMode = 'chat' | 'terminal'
type Agent = { id: string; label: string }

const modes = [
  { value: 'chat', title: '聊天', description: '富文本消息、图表和图片' },
  { value: 'terminal', title: '终端', description: '使用智能体自己的 CLI' },
] as const

// Decorative examples only. The entire card is one native radio target.
function ChatExample() {
  return <svg viewBox="0 0 284 226" fill="currentColor" fontSize="10.5">
    <rect x="136" y="13" width="138" height="25" rx="12" fill="var(--example-bubble)" />
    <text x="205" y="29" textAnchor="middle">帮我梳理一下登录流程</text>
    <g fill="var(--lumo-muted)">
      <path d="M10 51q5-8 11 0-6 8-11 0Z" stroke="currentColor" strokeWidth="1.1" fill="none" />
      <circle cx="15.5" cy="51" r="1.6" />
      <text x="26" y="55">读取了</text>
    </g>
    <text x="63" y="55" fontFamily="var(--lumo-mono)">auth.ts</text>
    <text x="10" y="76">登录从表单提交开始，服务端验证密码后</text>
    <text x="10" y="92">创建会话，并重定向到应用。</text>
    <g fill="none" stroke="var(--example-link)" strokeWidth="1.4" strokeLinejoin="round">
      <path d="M57 136h17m-4-4 4 4-4 4m67-4h17m-4-4 4 4-4 4m54-4h18m-4-4 4 4-4 4" />
      {[[10, 42], [79, 53], [159, 41], [227, 45]].map(([x, width]) =>
        <rect key={x} x={x} y="123" width={width} height="26" rx="6" fill="var(--example-node)" />)}
    </g>
    <g textAnchor="middle" fontWeight="500">
      <text x="31" y="140">表单</text><text x="106" y="140">/login</text>
      <text x="179" y="140">会话</text><text x="249" y="140">应用</text>
    </g>
    <g fill="var(--lumo-faint)" textAnchor="middle" fontSize="9">
      <text x="66" y="115">密码</text><text x="146" y="115">验证</text><text x="214" y="115">Cookie</text>
    </g>
    <rect x="9" y="167" width="266" height="50" rx="10" fill="var(--example-bubble)" stroke="var(--lumo-line)" />
    <g fill="var(--lumo-faint)" fontSize="9.5">
      <text x="19" y="185">发消息，@ 引用文件，/ 使用命令</text>
      <path d="M23 197v10m-5-5h10" stroke="currentColor" />
      <text x="37" y="205">请求批准</text>
    </g>
    <circle cx="257" cy="201" r="9" fill="var(--example-send)" />
    <path d="M257 205v-8m-3 3 3-3 3 3" fill="none" stroke="var(--lumo-ink)" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
}

function TerminalExample({ agent }: { agent: Agent }) {
  const shell = agent.id === 'local-shell'
  return <svg viewBox="0 0 284 226" fill="currentColor" fontFamily="var(--lumo-mono)" fontSize="10.5">
    {agent.id === 'claude-code'
      ? <image href={ENGINE_LOGOS['claude-code']!.src} x="11" y="11" width="26" height="26" />
      : <text x="13" y="27" fontSize="16" fontWeight="bold" fill="var(--example-success)">&gt;_</text>}
    <text x="44" y="22" fontWeight="bold">{agent.label}</text>
    <text x="44" y="37" fill="var(--lumo-faint)">~/projects/app</text>
    {shell ? <>
      <text x="13" y="66">❯ git status --short</text>
      <text x="26" y="85" fill="var(--example-success)">M  src/auth.ts</text>
      <text x="26" y="102">M  src/login.tsx</text>
    </> : <>
      <text x="13" y="62" fill="var(--lumo-faint)">❯ 帮我梳理一下登录流程</text>
      <circle cx="16" cy="78" r="3" fill="var(--example-success)" />
      <text x="25" y="82"><tspan fontWeight="bold">Read</tspan>(src/auth.ts)</text>
      <text x="25" y="98" fill="var(--lumo-faint)">└ Read 42 lines</text>
      <circle cx="16" cy="115" r="3" />
      <text x="25" y="119">登录从表单提交开始，服务端验证密码后</text>
      <text x="25" y="135">创建会话，并重定向到应用。</text>
    </>}
    <path d="M13 184h258M13 207h258" stroke="var(--lumo-faint)" opacity=".65" />
    <text x="13" y="199" fontWeight="bold">❯</text><rect x="25" y="190" width="6" height="11" />
  </svg>
}

function ModePreview({ chat, agent }: { chat: boolean; agent: Agent }) {
  return <span aria-hidden="true" className="lumo-mode-preview">
    <span className="lumo-mode-window">
      <span className="lumo-mode-bar">
        <span>
          {agent.id === 'local-shell' ? <b>&gt;_</b> : <EngineLogo engineId={agent.id} small />}
          <span>{chat ? '解释登录流程' : agent.label}</span>
          <CloseIcon size={11} />
        </span>
        <AddIcon size={13} />
      </span>
      {chat ? <ChatExample /> : <TerminalExample agent={agent} />}
    </span>
  </span>
}

export function AgentOpenModePicker({ value, onChange, disabled = false, agent, terminalAgent = agent }: {
  value: AgentOpenMode
  onChange(mode: AgentOpenMode): void
  disabled?: boolean
  agent: Agent
  terminalAgent?: Agent
}) {
  const name = useId()
  return <div className="lumo-agent-open-mode" role="radiogroup" aria-label="打开方式" aria-disabled={disabled}>
    {modes.map(mode => {
      const id = name + '-' + mode.value
      return <label key={mode.value}>
        <input type="radio" name={name} value={mode.value} checked={value === mode.value} disabled={disabled}
          aria-labelledby={id} aria-describedby={id + '-description'} onChange={() => onChange(mode.value)} />
        <ModePreview chat={mode.value === 'chat'} agent={mode.value === 'chat' ? agent : terminalAgent} />
        <span className="lumo-mode-label">
          <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
            <circle cx="9" cy="9" r="8.25" fill="none" stroke="var(--lumo-faint)" />
            <path d="m5.1 9.1 2.5 2.5 5.2-5.2" fill="none" stroke="var(--lumo-bg)" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <strong id={id}>{mode.title}</strong>
          <span id={id + '-description'}>{mode.value === 'terminal' && terminalAgent.id === 'local-shell' ? '在项目目录使用本机 Shell' : mode.description}</span>
        </span>
      </label>
    })}
  </div>
}
