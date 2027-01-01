import { useEffect, useRef, useState } from 'react'
import type { SessionModels } from '../../../acp-engines/src/session-models.ts'
import { toolDefaultModelId, toolModelDrifted, toolModelSource, type ToolConfigModelLike } from '../../../acp-engines/src/tool-model-view.ts'
import { scopeKey, type SessionIdentity } from './acp-session-state.ts'
import { acpTimedCall } from './acp-timed-request.ts'
import { AgentModelSelect } from './agent-model-select.tsx'
import { AgentProjectPicker } from './agent-project-picker.tsx'

export function ModelCatalogNotice() {
  return <small className="lumo-muted">读取模型时会临时连接工具，读取后关闭会话，不发送任务。首次连接可能下载适配器。实际模型权限以执行时的检查为准。</small>
}

interface ModelCatalog { models: SessionModels | null; identity: SessionIdentity; configModel?: ToolConfigModelLike }

/** Model catalogs belong to a tool, workspace and trusted identity; they are never global presets. */
export const EngineModelPicker = ({ engineId, identity, available, cwd, setCwd, modelId, setModelId, disabled = false, hideWorkspace = false, sharedNotice = false, label, autoLoad = false, configModel, onModels }: {
  engineId: string; identity: string; available: boolean; cwd: string; setCwd(value: string): void
  modelId?: string | undefined; setModelId(value: string): void; disabled?: boolean
  hideWorkspace?: boolean; label?: string | undefined; autoLoad?: boolean
  sharedNotice?: boolean
  onModels?: (models: SessionModels | undefined) => void
  /** 工具自身配置里的当前模型；用于说明「不选模型时工具实际会用哪个」 */
  configModel?: ToolConfigModelLike | undefined
}) => {
  const [catalog, setCatalog] = useState<ModelCatalog>(), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const models = catalog?.models
  useEffect(() => { onModels?.(models ?? undefined) }, [models, onModels])
  const workBuddy = engineId === 'workbuddy'
  const config = workBuddy && catalog ? catalog.configModel : configModel
  const desktop = toolDefaultModelId(config)
  const actual = workBuddy || engineId === 'trae' ? models?.currentModelId : undefined
  const defaultLabel = actual ? `${workBuddy && actual === desktop ? '跟随 WorkBuddy' : '会话默认'} · ${actual}` : undefined
  const request = useRef<AbortController | undefined>(undefined)
  const autoLoadAttempted = useRef(false)
  const element = useRef<HTMLDivElement>(null)
  const reset = () => { request.current?.abort(); request.current = undefined; setCatalog(undefined); setBusy(false); setError('') }
  const preference = workBuddy ? configModel?.modelId : undefined
  useEffect(() => { reset(); autoLoadAttempted.current = false; return () => { request.current?.abort(); request.current = undefined } }, [engineId, identity, cwd, preference])
  useEffect(() => { if (models?.availableModels.length) element.current?.querySelector<HTMLSelectElement>('.lumo-agent-model select')?.focus() }, [models])
  const inspect = async () => {
    if (disabled || request.current || !available) return
    if (!cwd.trim()) { setError('请先选择项目文件夹，再读取模型。'); element.current?.querySelector<HTMLElement>('.lumo-agent-project-picker :is(input, select)')?.focus(); return }
    const controller = new AbortController(); request.current = controller; setBusy(true); setError('')
    try {
      const result = await acpTimedCall<ModelCatalog>(`/lumo/api/acp/engines/${encodeURIComponent(engineId)}/models`, {
        method: 'POST', body: JSON.stringify({ cwd: cwd.trim() }), signal: controller.signal,
      }, 90_000, '读取当前工具的模型超时，请检查该工具的登录与连接后重试。')
      if (controller.signal.aborted || request.current !== controller) return
      if (!result.identity || scopeKey(result.identity) !== identity) throw new Error('身份已变化，请刷新 Agent 工作台后重新连接')
      setCatalog(result)
    } catch (e) { if (!controller.signal.aborted && request.current === controller) { setCatalog(undefined); setError(e instanceof Error ? e.message : String(e)) } }
    finally { if (request.current === controller) { request.current = undefined; setBusy(false) } }
  }
  useEffect(() => {
    if (autoLoad && models === undefined && !autoLoadAttempted.current && available && !disabled) {
      autoLoadAttempted.current = true
      void inspect()
    }
  }, [autoLoad, engineId, identity, cwd, preference, available, disabled, models])
  return <div ref={element} className="lumo-engine-model-picker">
    {!hideWorkspace ? <AgentProjectPicker label="工具工作区目录" value={cwd} disabled={disabled || busy} onChange={value => { reset(); setCwd(value) }} /> : null}
    <AgentModelSelect models={models} value={modelId ?? ''} disabled={disabled || busy || !available} loading={busy} load={() => void inspect()} allowDefault defaultLabel={defaultLabel} {...(label ? { label } : {})} onChange={setModelId} />
    {workBuddy && config ? <p className="lumo-muted" title={toolModelSource(config)}>
      WorkBuddy 桌面端选择了 <code>{desktop}</code>
      {modelId ? `，已固定使用 ${modelId}。` : catalog && actual !== desktop
        ? actual ? `，当前连接未采用该选择，默认使用 ${actual}。` : '，当前连接尚未确认会话模型。'
        : '。'}
    </p> : null}
    {!workBuddy && config ? <p className="lumo-muted">工具当前模型：<code>{desktop}</code>{modelId && toolModelDrifted(config, modelId) ? ' · 已固定其他模型，会覆盖工具当前选择' : ''}</p> : null}
    {busy || error || modelId || models !== undefined ? <div className="lumo-model-actions">
      {busy ? <button type="button" onClick={reset}>取消读取模型</button> : null}
      {modelId ? <button type="button" disabled={disabled || busy} onClick={() => setModelId('')}>跟随工具当前模型</button> : null}
      {(models !== undefined || error) && !busy ? <button type="button" disabled={disabled || !available} onClick={() => void inspect()}>重新读取模型</button> : null}
    </div> : null}
    {config || !sharedNotice ? <details className="lumo-model-help">
      <summary>{config ? '模型来源' : '连接说明'}</summary>
      {config ? <small>{toolModelSource(config)}</small> : null}
      {!sharedNotice ? <ModelCatalogNotice /> : null}
    </details> : null}
    {models !== undefined ? <p role="status">{models?.availableModels.length ? `连接成功 · ${models.availableModels.length} 个可选模型` : '连接成功；此工具未提供模型列表，请使用工具自身配置。'}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {modelId && models !== undefined && !models?.availableModels.some(m => m.id === modelId) ? <p role="status">已保存的模型未出现在当前列表中，请重新选择或使用默认模型。</p> : null}
  </div>
}
