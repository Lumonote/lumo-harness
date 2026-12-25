import { useEffect, useState } from 'react'
import type { EngineProbeView } from './acp-session-panel.tsx'
import { EngineModelPicker } from './engine-model-picker.tsx'
import { ChatButton } from './chat-button.tsx'
import { EngineLogo } from './engine-logo.tsx'
import { CliInstallationPanel } from './cli-installation-panel.tsx'

export type AgentSeed = { engineId: string; modelId?: string }
export const DevelopmentTools = ({ engines, engineNotice, identity, refresh, createAgent, openSession }: {
  engines: EngineProbeView[]; engineNotice?: string; identity: string; refresh(): void | Promise<void>; createAgent(seed: AgentSeed): void; openSession(engineId: string, cwd: string, modelId?: string): void
}) => {
  const [query, setQuery] = useState(''), [selected, setSelected] = useState(engines.find(e => e.available)?.id ?? engines[0]?.id ?? '')
  const [cwd, setCwd] = useState(''), [modelId, setModelId] = useState('')
  const [installationRevision, setInstallationRevision] = useState(0)
  const choose = (id: string) => { setSelected(id); setModelId('') }
  useEffect(() => { if (!engines.some(e => e.id === selected)) choose(engines.find(e => e.available)?.id ?? engines[0]?.id ?? '') }, [engines, selected])
  const shown = engines.filter(e => `${e.label} ${e.id}`.toLowerCase().includes(query.trim().toLowerCase()))
  const current = shown.find(e => e.id === selected) ?? shown[0]
  const [checking, setChecking] = useState(false)
  const inspect = async () => { setChecking(true); try { await refresh() } finally { setChecking(false) } }
  return <section className="lumo-dev-tools" aria-label="开发工具与模型">
    <header><h2>开发工具与模型</h2><p role="status">{engines.length ? `已检测到 ${engines.filter(engine => engine.available).length} / ${engines.length} 个工具` : engineNotice}</p></header>
    <div className="lumo-role-toolbar"><input type="search" aria-label="搜索开发工具" placeholder="搜索工具名称" value={query} onChange={event => {
      const next = event.target.value; setQuery(next)
      const matches = engines.filter(engine => `${engine.label} ${engine.id}`.toLowerCase().includes(next.trim().toLowerCase()))
      if (!matches.some(engine => engine.id === selected)) choose(matches[0]?.id ?? '')
    }} /><ChatButton type="button" disabled={checking} onClick={() => void inspect()}>{checking ? '正在检测…' : '重新检测工具'}</ChatButton></div>
    <div className="lumo-dev-layout"><div className="lumo-dev-catalog" aria-label="开发工具目录">{shown.map(engine => <button type="button" key={engine.id} aria-pressed={engine.id === current?.id} title={engine.available ? engine.label : engine.reason} onClick={() => { if (engine.id !== selected) choose(engine.id) }}>
      <EngineLogo engineId={engine.id} small /><b>{engine.label}</b>
      <small data-available={engine.available}>{engine.available ? engine.launchKind === 'on-demand' ? '适配器按需启动' : '已检测到入口' : '未就绪'}</small>
    </button>)}{engines.length && !shown.length ? <p>没有匹配的开发工具。</p> : null}</div>
    {current ? <section className="lumo-dev-detail" aria-label={`${current.label} 配置`}><h3 className="lumo-engine-heading"><EngineLogo engineId={current.id} /><span>{current.label}</span></h3>
      {current.integration ? <p className="lumo-muted">{current.integration === 'community-adapter' ? '社区 ACP 适配器' : '原生 ACP 接入'}</p> : null}
      {current.homepage ? <p><a href={current.homepage} target="_blank" rel="noreferrer">安装与接入说明</a></p> : null}
      <p className="lumo-muted">{current.id === 'workbuddy' && current.available ? '新会话跟随 WorkBuddy 桌面端的新任务模型。也可以在下方固定模型。' : current.authHint || '沿用此工具的本机登录与配置。请先在终端完成该工具的首次登录。'}</p>
      {!current.available ? <p role="status">{current.reason}</p> : null}
      <EngineModelPicker key={`${current.id}:${installationRevision}`} engineId={current.id} identity={identity} available={current.available} configModel={current.configModel} cwd={cwd} setCwd={value => { setCwd(value); setModelId('') }} modelId={modelId} setModelId={setModelId} />
      <div className="lumo-role-toolbar"><ChatButton type="button" variant="primary" disabled={!current.available} onClick={() => createAgent({ engineId: current.id, ...(modelId ? { modelId } : {}) })}>用此工具创建 Agent</ChatButton>
        <ChatButton type="button" disabled={!current.available || !cwd.trim()} onClick={() => openSession(current.id, cwd.trim(), modelId || undefined)}>打开独立会话</ChatButton></div>
      <CliInstallationPanel key={`${identity}:${current.id}`} engineId={current.id} available={current.available} onChanged={() => { setInstallationRevision(n => n + 1); setModelId(''); refresh() }} />
    </section> : null}</div>
  </section>
}
