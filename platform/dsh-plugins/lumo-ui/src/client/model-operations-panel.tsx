import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'

import { isModelRoutingPolicy, modelRoutingPolicies, type ModelRoutingPolicy } from '../model-routing-policy.ts'
import { ModelComparison } from './model-comparison.tsx'
import './model-operations-panel.css'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
export interface Deployment {
  outcomeSuccesses?: number; outcomeFailures?: number
  id: string; logicalModel: string; actualModel: string; upstreamBaseUrl: string; apiKeySet: boolean
  priceInPerMtok: number; priceOutPerMtok: number; tenantAllowlist: string[]; capabilities: string[]
  enabled: boolean; healthy: boolean; approvedFallback: boolean; priority: number; failures: number; circuitUntil: string | null
  routingPolicy?: ModelRoutingPolicy; latencyMs?: number | null; providerEnabled?: boolean
}
interface Pending {
  id: string; logicalModel: string; actualModel: string; deploymentId: string; phase: string; usageState: string
  upstreamRequestId: string; strict: boolean; reservedTokens: number; reservedCents: number; rateIn: number | null; rateOut: number | null
  context: { userId: string; projectId: string; componentId: string; sessionRef: string }; createdAt: string
}
const base = '/lumo/api/model-operations'
const button = 'lumo-button lumo-secondary'
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const policyLabels = {
  priority: '优先级', balanced: '智能均衡', quality: '质量优先', latency: '速度优先', price: '成本优先',
} satisfies Record<ModelRoutingPolicy, string>
const policyHelp = {
  priority: '优先级数值较小的部署排在前面，同值按部署标识排序。',
  balanced: '综合评估平滑成功率、观测延迟和请求预估费用，权重分别为 50%、25%、25%。',
  quality: '按历史请求成功率平滑排序，减少小样本偏差。该指标衡量请求可靠性，无法评判回答内容。',
  latency: '优先选择观测延迟较低的部署，缺少延迟样本的部署排在后面。',
  price: '按本次请求输入量和输出上限估算费用，优先选择费用较低的部署。',
} satisfies Record<ModelRoutingPolicy, string>

function RoutingFields({ draft, rows }: { draft: Deployment | undefined; rows: Deployment[] }) {
  const [model, setModel] = useState(draft?.logicalModel ?? '')
  const [choice, setChoice] = useState<ModelRoutingPolicy>()
  const current = rows.find(row => row.logicalModel === model.trim())?.routingPolicy
  const selected = choice ?? (isModelRoutingPolicy(current) ? current : undefined)
  const changed = choice !== undefined && choice !== current
  return <>
    <label>逻辑模型<input name="logicalModel" required value={model} onChange={e => { setModel(e.target.value); setChoice(undefined) }} /></label>
    <small>逻辑模型须先在平台提供方目录登记。同一逻辑模型下的部署共用路由策略。</small>
    <label>逻辑模型路由策略<select name="routingPolicy" value={selected ?? ''} onChange={e => {
      const next = e.target.value
      setChoice(isModelRoutingPolicy(next) ? next : undefined)
    }}>
      {!isModelRoutingPolicy(current) && <option value="">沿用网关策略</option>}
      {modelRoutingPolicies.map(policy => <option key={policy} value={policy}>{policyLabels[policy]}</option>)}
    </select></label>
    <small>{selected ? policyHelp[selected] : '保存时保留网关配置，新逻辑模型默认按优先级路由。'}</small>
    {changed && <p role="status">保存后将对「{model.trim()}」的所有部署应用{policyLabels[choice]}策略。</p>}
  </>
}
const list = (value: FormDataEntryValue | null) => [...new Set(String(value ?? '').split(/[\n,]/u).map(value => value.trim()).filter(Boolean))]

export function ModelOperationsPanel({ request, actor, platformAdmin }: { request: Request; actor: { realm: string; userId: string }; platformAdmin: boolean }) {
  const [deployments, setDeployments] = useState<Deployment[]>([]), [pending, setPending] = useState<Pending[]>([])
  const [editing, setEditing] = useState<Deployment | 'new' | null>(null), [selected, setSelected] = useState<Pending | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const [loaded, setLoaded] = useState(false)
  const epoch = useRef(0), locked = useRef(false)
  const load = useCallback(async () => {
    const generation = ++epoch.current
    if (!platformAdmin) { setDeployments([]); setPending([]); return }
    setBusy(true); setLoaded(false)
    try {
      const [rows, intents] = await Promise.all([request<Deployment[]>(`${base}/deployments`), request<Pending[]>(`${base}/metering/pending`)])
      if (!Array.isArray(rows) || !Array.isArray(intents)) throw new Error('模型管理响应无效')
      if (generation === epoch.current) { setDeployments(rows); setPending(intents); setError(''); setLoaded(true) }
    } catch (reason) {
      if (generation === epoch.current) { setDeployments([]); setPending([]); setEditing(null); setSelected(null); setError(message(reason)) }
    } finally { if (generation === epoch.current) setBusy(false) }
  }, [request, actor.realm, actor.userId, platformAdmin])
  useEffect(() => { locked.current = false; setBusy(false); setEditing(null); setSelected(null); setNotice(''); setError(''); setDeployments([]); setPending([]); void load(); return () => { ++epoch.current } }, [load])
  const mutate = async (path: string, method: string, body: unknown, done: (value: unknown) => string) => {
    if (locked.current || !platformAdmin) return
    locked.current = true; setBusy(true); setError(''); setNotice('')
    const generation = ++epoch.current
    try {
      const result = await request<unknown>(`${base}/${path}`, { method, body: JSON.stringify(body) })
      if (generation !== epoch.current) return
      setNotice(done(result)); setEditing(null); setSelected(null)
      locked.current = false; setBusy(false)
      await load()
    } catch (reason) { if (generation === epoch.current) setError(message(reason)) }
    finally { if (generation === epoch.current) { locked.current = false; setBusy(false) } }
  }
  const saveDeployment = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!editing || busy || !loaded) return
    const fields = new FormData(event.currentTarget)
    const id = editing !== 'new' ? editing.id : String(fields.get('id')).trim()
    const key = String(fields.get('apiKey') ?? '')
    const url = String(fields.get('upstreamBaseUrl')).trim()
    const logicalModel = String(fields.get('logicalModel')).trim()
    const policy = fields.get('routingPolicy')
    const previous = deployments.find(row => row.logicalModel === logicalModel)?.routingPolicy
    if (editing === 'new' && deployments.some(row => row.id === id)) {
      setError('此部署标识已存在，请从部署列表选择编辑。'); return
    }
    if (key && fields.has('clearKey')) { setError('替换密钥和清除密钥只能选择一项。'); return }
    if (editing !== 'new' && editing.apiKeySet && !key.trim() && !fields.has('clearKey') &&
        url.replace(/\/+$/u, '') !== editing.upstreamBaseUrl.replace(/\/+$/u, '')) {
      setError('提供方地址已改变，请替换或明确清除现有密钥。'); return
    }
    const body = {
      logicalModel, actualModel: String(fields.get('actualModel')).trim(), upstreamBaseUrl: url,
      priceInPerMtok: Number(fields.get('priceInPerMtok')), priceOutPerMtok: Number(fields.get('priceOutPerMtok')), priority: Number(fields.get('priority')),
      tenantAllowlist: list(fields.get('tenantAllowlist')), capabilities: list(fields.get('capabilities')),
      enabled: fields.has('enabled'), healthy: fields.has('healthy'), approvedFallback: fields.has('approvedFallback'),
      ...(isModelRoutingPolicy(policy) && policy !== previous ? { routingPolicy: policy } : {}),
      ...(fields.has('clearKey') ? { apiKey: '' } : key ? { apiKey: key } : {}),
    }
    void mutate(`deployments/${encodeURIComponent(id)}`, 'PUT', body, () => '模型部署已保存。')
  }
  const reconcile = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!selected || busy || !loaded) return
    const fields = new FormData(event.currentTarget)
    const inputTokens = Number(fields.get('inputTokens')), outputTokens = Number(fields.get('outputTokens'))
    const evidence = String(fields.get('evidence') ?? '').trim()
    if (!evidence || !event.currentTarget.checkValidity() || ![inputTokens, outputTokens, inputTokens + outputTokens].every(Number.isSafeInteger)) {
      setError('请核对实际用量、缺失费率并填写有效证据。'); return
    }
    const usage = { state: 'known', inputTokens, outputTokens,
      ...(fields.get('upstreamRequestId') ? { upstreamRequestId: String(fields.get('upstreamRequestId')).trim() } : {}),
      ...(fields.get('actualModel') ? { actualModel: String(fields.get('actualModel')).trim() } : {}),
      ...(selected.rateIn === null ? { rateIn: Number(fields.get('rateIn')) } : {}),
      ...(selected.rateOut === null ? { rateOut: Number(fields.get('rateOut')) } : {}),
    }
    void mutate(`metering/${encodeURIComponent(selected.id)}/reconcile`, 'POST', { usage, evidence }, value => (value as { settled?: boolean })?.settled ? '用量已核对并入账。' : '本次未新增结算，请检查当前状态与费率。')
  }
  const draft = editing && editing !== 'new' ? editing : undefined
  const edit = (target: Deployment | 'new' | null) => {
    setError(''); setNotice(''); setEditing(target)
  }
  if (!platformAdmin) return null
  return <section className="lumo-cluster-panel lumo-model-operations" aria-label="模型部署与费用核对" aria-busy={busy}>
    <div className="lumo-section-title"><h2>模型部署与费用核对</h2><button className={button} disabled={busy} onClick={() => { setEditing(null); setSelected(null); void load() }}>刷新模型管理</button></div>
    <p>管理平台级部署、允许访问的租户和候补模型。未知用量保留待核对，确认提供方证据后再入账。</p>
    {error ? <p role="alert">{error}</p> : null}{notice ? <p role="status">{notice}</p> : null}
    {deployments.length ? <ModelComparison rows={deployments} /> : null}
    <div className="lumo-section-title"><h3>部署</h3><button className={button} disabled={!loaded || busy} onClick={() => edit('new')}>新增模型部署</button></div>
    <div className="lumo-cluster-list">{deployments.map(row => <div key={row.id}>
      <span>
        <b>{row.id} · {row.logicalModel} → {row.actualModel}</b>
        <small>{isModelRoutingPolicy(row.routingPolicy) ? policyLabels[row.routingPolicy] : '策略未知'} · {row.enabled ? '启用' : '停用'} · {row.healthy ? '健康' : '不可用'} · {row.failures} 次连续失败
          {row.providerEnabled === false && ' · 提供方停用'}
          {row.circuitUntil && Date.parse(row.circuitUntil) > Date.now() && ` · 熔断至 ${row.circuitUntil}`}
        </small>
      </span>
      <button className={button} aria-label={`编辑 ${row.id}`} disabled={busy} onClick={() => edit(row)}>编辑</button>
    </div>)}</div>
    {editing ? <form key={draft ? 'existing:' + draft.id : 'new'} onSubmit={saveDeployment}><fieldset disabled={busy}><legend>{draft ? `编辑部署 ${draft.id}` : '新增部署'}</legend>
      {!draft ? <label>部署标识<input name="id" required maxLength={128} pattern="[A-Za-z0-9_.:\-]+" /></label> : null}
      <RoutingFields draft={draft} rows={deployments} />
      <label>实际模型<input name="actualModel" required maxLength={256} defaultValue={draft?.actualModel} /></label>
      <label>提供方地址<input name="upstreamBaseUrl" type="url" required defaultValue={draft?.upstreamBaseUrl} /></label>
      <label>输入费率（美元/百万 token）<input name="priceInPerMtok" type="number" min="0" step="any" required defaultValue={draft?.priceInPerMtok} /></label>
      <label>输出费率（美元/百万 token）<input name="priceOutPerMtok" type="number" min="0" step="any" required defaultValue={draft?.priceOutPerMtok} /></label>
      <label>优先级<input name="priority" type="number" step="1" required defaultValue={draft?.priority ?? 0} /></label>
      <small>同一逻辑模型中，优先级最靠前的部署可参与首选。其他部署需获准作为候补。首选失败后只尝试获准的候补。</small>
      <label>允许租户（每行一个，空表示拒绝全部）<textarea name="tenantAllowlist" defaultValue={draft?.tenantAllowlist.join('\n')} /></label>
      <label>能力（每行一个）<textarea name="capabilities" defaultValue={draft?.capabilities.join('\n') ?? 'chat'} /></label>
      <div className="lumo-form-actions">
        <label className="lumo-cluster-checkbox"><input type="checkbox" name="enabled" defaultChecked={draft?.enabled ?? true} />启用部署</label>
        <label className="lumo-cluster-checkbox"><input type="checkbox" name="healthy" defaultChecked={draft?.healthy ?? true} />健康可用</label>
        <label className="lumo-cluster-checkbox"><input type="checkbox" name="approvedFallback" defaultChecked={draft?.approvedFallback ?? false} />允许作为候补</label>
      </div>
      <label>替换密钥<input name="apiKey" type="password" autoComplete="new-password" /></label>
      <small>{draft?.apiKeySet ? '留空保留现有密钥。更换提供方地址需替换或明确清除密钥。' : '尚未配置密钥。'}</small>
      {draft?.apiKeySet ? <label className="lumo-cluster-checkbox"><input type="checkbox" name="clearKey" />清除现有密钥</label> : null}
      <div className="lumo-form-actions">
        <button className={button}>保存模型部署</button><button type="button" className={button} onClick={() => edit(null)}>关闭部署编辑</button>
      </div>
    </fieldset></form> : null}
    <h3>待结算用量</h3><p>按时间显示最早的 100 条。预留值为上限，实际用量以核对结果为准。</p>
    {pending.length ? <ul>{pending.map(row => <li key={row.id}><b>{row.logicalModel}</b> · {row.context.userId} · {row.context.projectId || '无项目'} · {row.phase} / {row.usageState} · {row.reservedTokens} tokens / {row.reservedCents} 美分预留<button className={button} disabled={busy} onClick={() => setSelected(row)}>核对 {row.id}</button></li>)}</ul> : loaded && <p>当前没有待核对记录。</p>}
    {selected ? <form key={selected.id} onSubmit={reconcile}><fieldset disabled={busy}><legend>核对用量 {selected.id}</legend>
      <label>已确认输入 tokens<input name="inputTokens" type="number" min="0" step="1" required /></label><label>已确认输出 tokens<input name="outputTokens" type="number" min="0" step="1" required /></label>
      <label>提供方请求标识<input name="upstreamRequestId" defaultValue={selected.upstreamRequestId} /></label><label>核对后的实际模型<input name="actualModel" defaultValue={selected.actualModel} /></label>
      {selected.rateIn === null ? <label>缺失输入费率（美元/百万 token）<input name="rateIn" type="number" min="0" step="any" required /></label> : null}
      {selected.rateOut === null ? <label>缺失输出费率（美元/百万 token）<input name="rateOut" type="number" min="0" step="any" required /></label> : null}
      <label>提供方证据及核对说明<textarea name="evidence" required maxLength={16000} /></label><button className={button}>确认用量并结算</button><button type="button" className={button} onClick={() => setSelected(null)}>关闭用量核对</button>
    </fieldset></form> : null}
  </section>
}
