import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'

import { ModelComparison } from './model-comparison.tsx'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
export interface Deployment {
  outcomeSuccesses?: number; outcomeFailures?: number
  id: string; logicalModel: string; actualModel: string; upstreamBaseUrl: string; apiKeySet: boolean
  priceInPerMtok: number; priceOutPerMtok: number; tenantAllowlist: string[]; capabilities: string[]
  enabled: boolean; healthy: boolean; approvedFallback: boolean; priority: number; failures: number; circuitUntil: string | null
  routingPolicy?: 'priority' | 'price' | 'latency'; latencyMs?: number | null
}
interface Pending {
  id: string; logicalModel: string; actualModel: string; deploymentId: string; phase: string; usageState: string
  upstreamRequestId: string; strict: boolean; reservedTokens: number; reservedCents: number; rateIn: number | null; rateOut: number | null
  context: { userId: string; projectId: string; componentId: string; sessionRef: string }; createdAt: string
}
const base = '/lumo/api/model-operations'
const button = 'lumo-button lumo-secondary'
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const list = (value: FormDataEntryValue | null) => [...new Set(String(value ?? '').split(/[\n,]/u).map(value => value.trim()).filter(Boolean))]

export function ModelOperationsPanel({ request, actor, platformAdmin }: { request: Request; actor: { realm: string; userId: string }; platformAdmin: boolean }) {
  const [deployments, setDeployments] = useState<Deployment[]>([]), [pending, setPending] = useState<Pending[]>([])
  const [editing, setEditing] = useState<Deployment | 'new' | null>(null), [selected, setSelected] = useState<Pending | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const epoch = useRef(0), locked = useRef(false)
  const load = useCallback(async () => {
    const generation = ++epoch.current
    if (!platformAdmin) { setDeployments([]); setPending([]); return }
    try {
      const [rows, intents] = await Promise.all([request<Deployment[]>(`${base}/deployments`), request<Pending[]>(`${base}/metering/pending`)])
      if (!Array.isArray(rows) || !Array.isArray(intents)) throw new Error('模型管理响应无效')
      if (generation === epoch.current) { setDeployments(rows); setPending(intents); setError('') }
    } catch (reason) {
      if (generation === epoch.current) { setDeployments([]); setPending([]); setEditing(null); setSelected(null); setError(message(reason)) }
    }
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
    event.preventDefault(); const fields = new FormData(event.currentTarget)
    const id = editing && editing !== 'new' ? editing.id : String(fields.get('id')).trim()
    const key = String(fields.get('apiKey') ?? '')
    const body = {
      logicalModel: String(fields.get('logicalModel')).trim(), actualModel: String(fields.get('actualModel')).trim(), upstreamBaseUrl: String(fields.get('upstreamBaseUrl')).trim(),
      priceInPerMtok: Number(fields.get('priceInPerMtok')), priceOutPerMtok: Number(fields.get('priceOutPerMtok')), priority: Number(fields.get('priority')),
      tenantAllowlist: list(fields.get('tenantAllowlist')), capabilities: list(fields.get('capabilities')),
      enabled: fields.has('enabled'), healthy: fields.has('healthy'), approvedFallback: fields.has('approvedFallback'),
      routingPolicy: String(fields.get('routingPolicy')),
      ...(fields.has('clearKey') ? { apiKey: '' } : key ? { apiKey: key } : {}),
    }
    void mutate(`deployments/${encodeURIComponent(id)}`, 'PUT', body, () => '模型部署已保存。')
  }
  const reconcile = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!selected) return
    const fields = new FormData(event.currentTarget)
    const usage = { state: 'known', inputTokens: Number(fields.get('inputTokens')), outputTokens: Number(fields.get('outputTokens')),
      ...(fields.get('upstreamRequestId') ? { upstreamRequestId: String(fields.get('upstreamRequestId')).trim() } : {}),
      ...(fields.get('actualModel') ? { actualModel: String(fields.get('actualModel')).trim() } : {}),
      ...(selected.rateIn === null ? { rateIn: Number(fields.get('rateIn')) } : {}),
      ...(selected.rateOut === null ? { rateOut: Number(fields.get('rateOut')) } : {}),
    }
    void mutate(`metering/${encodeURIComponent(selected.id)}/reconcile`, 'POST', { usage, evidence: String(fields.get('evidence')).trim() }, value => (value as { settled?: boolean })?.settled ? '用量已核对并入账。' : '本次未新增结算，请检查当前状态与费率。')
  }
  const draft = editing && editing !== 'new' ? editing : undefined
  if (!platformAdmin) return null
  return <section className="lumo-cluster-panel" aria-label="模型部署与费用核对" aria-busy={busy}>
    <div className="lumo-section-title"><h2>模型部署与费用核对</h2><button className={button} disabled={busy} onClick={() => { setEditing(null); setSelected(null); void load() }}>刷新模型管理</button></div>
    <p>管理平台级部署、允许访问的租户和候补模型；未知用量保留待核对，确认提供方证据后再入账。</p>
    {error ? <p role="alert">{error}</p> : null}{notice ? <p role="status">{notice}</p> : null}
    {deployments.length ? <ModelComparison rows={deployments} /> : null}
    <h3>部署</h3><button className={button} disabled={busy} onClick={() => setEditing('new')}>新增模型部署</button>
    <ul>{deployments.map(row => <li key={row.id}><b>{row.id}</b> · {row.logicalModel} → {row.actualModel} · {row.enabled ? '启用' : '停用'} · {row.healthy ? '健康' : '不可用'} · {row.failures} 次失败{row.circuitUntil ? ` · 熔断至 ${row.circuitUntil}` : ''}<button className={button} disabled={busy} onClick={() => setEditing(row)}>编辑 {row.id}</button></li>)}</ul>
    {editing ? <form key={draft?.id ?? 'new'} onSubmit={saveDeployment}><fieldset disabled={busy}><legend>{draft ? `编辑部署 ${draft.id}` : '新增部署'}</legend>
      {!draft ? <label>部署标识<input name="id" required maxLength={128} pattern="[A-Za-z0-9_.:-]+" /></label> : null}
      <label>逻辑模型<input name="logicalModel" required defaultValue={draft?.logicalModel} /></label><small>逻辑模型必须已在平台提供方目录登记。</small>
      <label>实际模型<input name="actualModel" required maxLength={256} defaultValue={draft?.actualModel} /></label>
      <label>提供方地址<input name="upstreamBaseUrl" type="url" required defaultValue={draft?.upstreamBaseUrl} /></label>
      <label>输入费率（美元/百万 token）<input name="priceInPerMtok" type="number" min="0" step="any" required defaultValue={draft?.priceInPerMtok} /></label>
      <label>输出费率（美元/百万 token）<input name="priceOutPerMtok" type="number" min="0" step="any" required defaultValue={draft?.priceOutPerMtok} /></label>
      <label>优先级<input name="priority" type="number" step="1" required defaultValue={draft?.priority ?? 0} /></label>
      <label>逻辑模型路由策略<select name="routingPolicy" defaultValue={draft?.routingPolicy ?? 'priority'}><option value="priority">优先级</option><option value="price">较低价格</option><option value="latency">较低延迟</option></select></label><small>同一逻辑模型共用策略；仅在已批准候选中选择。{draft?.latencyMs == null ? '' : `当前观测延迟 ${draft.latencyMs.toFixed(0)} 毫秒。`}</small>
      <label>允许租户（每行一个，空表示拒绝全部）<textarea name="tenantAllowlist" defaultValue={draft?.tenantAllowlist.join('\n')} /></label>
      <label>能力（每行一个）<textarea name="capabilities" defaultValue={draft?.capabilities.join('\n') ?? 'chat'} /></label>
      <label><input type="checkbox" name="enabled" defaultChecked={draft?.enabled ?? true} />启用部署</label><label><input type="checkbox" name="healthy" defaultChecked={draft?.healthy ?? true} />健康可用</label><label><input type="checkbox" name="approvedFallback" defaultChecked={draft?.approvedFallback ?? false} />允许作为候补</label>
      <label>替换密钥<input name="apiKey" type="password" autoComplete="new-password" /></label><small>{draft?.apiKeySet ? '已配置密钥；留空保留现有密钥。' : '尚未配置密钥。'}</small>
      {draft?.apiKeySet ? <label><input type="checkbox" name="clearKey" />清除现有密钥</label> : null}
      <button className={button}>保存模型部署</button><button type="button" className={button} onClick={() => setEditing(null)}>关闭部署编辑</button>
    </fieldset></form> : null}
    <h3>待结算用量</h3><p>按时间显示最早的 100 条；预留值是上限，不作为实际用量。</p>
    {pending.length ? <ul>{pending.map(row => <li key={row.id}><b>{row.logicalModel}</b> · {row.context.userId} · {row.context.projectId || '无项目'} · {row.phase} / {row.usageState} · {row.reservedTokens} tokens / {row.reservedCents} 美分预留<button className={button} disabled={busy} onClick={() => setSelected(row)}>核对 {row.id}</button></li>)}</ul> : <p>当前没有待核对记录。</p>}
    {selected ? <form key={selected.id} onSubmit={reconcile}><fieldset disabled={busy}><legend>核对用量 {selected.id}</legend>
      <label>已确认输入 tokens<input name="inputTokens" type="number" min="0" step="1" required /></label><label>已确认输出 tokens<input name="outputTokens" type="number" min="0" step="1" required /></label>
      <label>提供方请求标识<input name="upstreamRequestId" defaultValue={selected.upstreamRequestId} /></label><label>核对后的实际模型<input name="actualModel" defaultValue={selected.actualModel} /></label>
      {selected.rateIn === null ? <label>缺失输入费率（美元/百万 token）<input name="rateIn" type="number" min="0" step="any" required /></label> : null}
      {selected.rateOut === null ? <label>缺失输出费率（美元/百万 token）<input name="rateOut" type="number" min="0" step="any" required /></label> : null}
      <label>提供方证据及核对说明<textarea name="evidence" required maxLength={16000} /></label><button className={button}>确认用量并结算</button><button type="button" className={button} onClick={() => setSelected(null)}>关闭用量核对</button>
    </fieldset></form> : null}
  </section>
}
