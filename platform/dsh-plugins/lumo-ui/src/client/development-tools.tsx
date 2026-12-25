import { useEffect, useState } from 'react'
import type { EngineProbeView } from './acp-session-panel.tsx'
import { EngineModelPicker } from './engine-model-picker.tsx'
import { ChatButton } from './chat-button.tsx'
import { EngineLogo } from './engine-logo.tsx'
import { CliInstallationPanel } from './cli-installation-panel.tsx'
import { useConversationHost } from './conversation-host.ts'
import { CLOSE_EVENT } from './surface-navigation.ts'

const chat = { id: 'deepseek-harness', label: '普通对话', protocol: 'builtin', available: true }
const desktop = { id: 'claude-desktop', label: 'Claude Desktop', protocol: 'desktop', available: false }
const downloads: Record<string, [string, string]> = {
  'claude-desktop': ['下载 Claude Desktop', 'https://claude.com/download'],
  workbuddy: ['下载 WorkBuddy', 'https://www.workbuddy.cn/'],
  zcode: ['下载 ZCode 桌面端', 'https://zcode.z.ai/cn/docs/install'],
  hermes: ['安装 Hermes Agent', 'https://hermesagent.com/docs/getting-started/quickstart'],
  kiro: ['安装 Kiro CLI', 'https://kiro.dev/cli/'],
  muse: ['安装 Muse Code', 'https://dev.meta.ai/docs/muse-code'],
}
const statusText = (engine: EngineProbeView) => {
  if (engine === chat) return 'Lumo 内置'
  if (engine === desktop) return '桌面应用'
  if (engine.available) return engine.launchKind === 'on-demand' ? '适配器按需启动' : '已检测到入口'
  if (engine.managedInstall) return engine.integration === 'community-adapter' ? '可安装适配器' : '可在线安装'
  return Object.hasOwn(downloads, engine.id) ? '官网安装' : '未就绪'
}

export type AgentSeed = { engineId: string; modelId?: string }
export const DevelopmentTools = ({ engines, engineNotice, identity, refresh, createAgent, openSession }: {
  engines: EngineProbeView[]; engineNotice?: string; identity: string; refresh(): void | Promise<void>; createAgent(seed: AgentSeed): void; openSession(engineId: string, cwd: string, modelId?: string): void
}) => {
  const source = useConversationHost()
  const external = engines.filter(e => e.id !== chat.id && e.id !== desktop.id)
  const catalog: EngineProbeView[] = [chat, ...external, desktop]
  const [query, setQuery] = useState(''), [selected, setSelected] = useState('')
  const [cwd, setCwd] = useState(''), [modelId, setModelId] = useState('')
  const [installationRevision, setInstallationRevision] = useState(0)
  const choose = (id: string) => { setSelected(id); setModelId('') }
  const search = (text: string) => catalog.filter(e => `${e.label} ${e.id} ${e === chat ? 'DeepSeek Harness Lumo 内置' : ''}`.toLowerCase().includes(text.trim().toLowerCase()))
  const shown = search(query)
  const current = shown.find(e => e.id === selected) ?? shown.find(e => e !== chat && e.available) ?? shown[0]
  const download = current && Object.hasOwn(downloads, current.id) ? downloads[current.id] : undefined
  useEffect(() => { if (current && current.id !== selected && (external.length || query)) choose(current.id) }, [current?.id, selected, external.length, query])
  const [checking, setChecking] = useState(false)
  const inspect = async () => { setChecking(true); try { await refresh() } finally { setChecking(false) } }
  return <section className="lumo-dev-tools" aria-label="开发工具与模型">
    <header><h2>开发工具与模型</h2><p role="status">{external.length ? `已检测到 ${external.filter(engine => engine.available).length} / ${external.length} 个外部工具` : engineNotice}</p></header>
    <div className="lumo-role-toolbar"><input type="search" aria-label="搜索开发工具" placeholder="搜索工具名称" value={query} onChange={event => {
      const next = event.target.value; setQuery(next)
      const matches = search(next)
      if (!matches.some(engine => engine.id === selected)) choose(matches[0]?.id ?? '')
    }} /><ChatButton type="button" disabled={checking} onClick={() => void inspect()}>{checking ? '正在检测…' : '重新检测工具'}</ChatButton></div>
    <div className="lumo-dev-layout"><div className="lumo-dev-catalog" aria-label="开发工具目录">{shown.map(engine => <button type="button" key={engine.id} aria-pressed={engine.id === current?.id} title={engine.available ? engine.label : engine.reason} onClick={() => { if (engine.id !== selected) choose(engine.id) }}>
      <EngineLogo engineId={engine.id} small /><b>{engine.label}</b>
      <small data-available={engine.available}>{statusText(engine)}</small>
    </button>)}{!shown.length ? <p>没有匹配的开发工具。</p> : null}</div>
    {current ? <section className="lumo-dev-detail" aria-label={`${current.label} 配置`}><h3 className="lumo-engine-heading"><EngineLogo engineId={current.id} /><span>{current.label}</span></h3>
      {current === chat ? <>
        <p className="lumo-muted">Lumo 的普通对话由内置的 DeepSeek Harness 提供，模型可在对话中选择。</p>
        {source ? <ChatButton type="button" variant="primary" onClick={() => {
          window.dispatchEvent(new Event(CLOSE_EVENT))
          source.layout.selectPanel(null)
          source.uiWorkspace.startSession()
        }}>新建普通对话</ChatButton> : <p role="status">请从 Lumo 侧栏新建普通对话。</p>}
      </> : current === desktop ? <>
        <p className="lumo-muted">下载桌面应用后在本机打开。如需在群组中使用 Claude，请选择 Claude Code。</p>
        <a className="lumo-dev-download" href={download?.[1]} target="_blank" rel="noreferrer">{download?.[0]} ↗</a>
      </> : <>
      {current.integration ? <p className="lumo-muted">{current.integration === 'community-adapter' ? '社区 ACP 适配器' : '原生 ACP 接入'}</p> : null}
      {current.homepage || download ? <div className="lumo-dev-links">
        {download ? <a className="lumo-dev-download" href={download[1]} target="_blank" rel="noreferrer">{download[0]} ↗</a> : null}
        {current.homepage && current.homepage !== download?.[1] ? <a href={current.homepage} target="_blank" rel="noreferrer">安装与接入说明</a> : null}
      </div> : null}
      <p className="lumo-muted">{current.id === 'workbuddy' && current.available ? '新会话跟随 WorkBuddy 桌面端的新任务模型。也可以在下方固定模型。' : current.authHint || '沿用此工具的本机登录与配置。请先在终端完成该工具的首次登录。'}</p>
      {!current.available ? <p role="status">{current.reason}</p> : null}
      {current.available ? <>
      <EngineModelPicker key={`${current.id}:${installationRevision}`} engineId={current.id} identity={identity} available={current.available} configModel={current.configModel} cwd={cwd} setCwd={value => { setCwd(value); setModelId('') }} modelId={modelId} setModelId={setModelId} />
      <div className="lumo-role-toolbar"><ChatButton type="button" variant="primary" disabled={!current.available} onClick={() => createAgent({ engineId: current.id, ...(modelId ? { modelId } : {}) })}>用此工具创建 Agent</ChatButton>
        <ChatButton type="button" disabled={!current.available || !cwd.trim()} onClick={() => openSession(current.id, cwd.trim(), modelId || undefined)}>打开独立会话</ChatButton></div>
      </> : null}
      {current.managedInstall !== false ? <CliInstallationPanel key={`${identity}:${current.id}`} engineId={current.id} available={current.available} initiallyOpen={!!current.managedInstall && !current.available} onChanged={() => { setInstallationRevision(n => n + 1); setModelId(''); refresh() }} /> : null}
      </>}
    </section> : null}</div>
  </section>
}
