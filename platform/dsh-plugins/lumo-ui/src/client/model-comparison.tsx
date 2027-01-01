import { useState } from 'react'
import type { Deployment } from './model-operations-panel.tsx'
import './workbench-analysis.css'

type Sort = 'latency' | 'cost' | 'reliability'
const validCount = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 100_000_000
const validMetric = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
const usd = (n: number) => n > 0 && n < 0.000001 ? '<$0.000001' : '$' + n.toFixed(6)

export function compareModels(rows: Deployment[], input: number, output: number, sort: Sort, capability: string) {
  const valid = validCount(input) && validCount(output)
  return rows.filter(d => !capability || d.capabilities?.includes(capability)).map(d => {
    const success = d.outcomeSuccesses, failure = d.outcomeFailures
    const samples = success != null && failure != null && [success, failure, success + failure].every(n => Number.isSafeInteger(n) && n >= 0)
      ? success + failure : 0
    const estimate = valid && validMetric(d.priceInPerMtok) && validMetric(d.priceOutPerMtok)
      ? (input * d.priceInPerMtok + output * d.priceOutPerMtok) / 1e6 : undefined
    const cost = validMetric(estimate) ? estimate : undefined
    const latency = validMetric(d.latencyMs) ? d.latencyMs : undefined
    const reliability = samples ? success! / samples : undefined
    const score = sort === 'reliability' ? (reliability == null ? Infinity : -reliability) : (sort === 'cost' ? cost : latency) ?? Infinity
    return { d, samples, cost, latency, reliability, score }
  }).sort((a, b) => a.score - b.score || (sort === 'reliability' ? b.samples - a.samples : 0) || a.d.id.localeCompare(b.d.id))
}

function scope(d: Deployment, primary: boolean, tenant: string, now: number) {
  if (d.providerEnabled === false) return '提供方停用'
  if (!d.enabled) return '部署停用'
  if (!d.healthy) return '健康检查未通过'
  if (d.circuitUntil && !Number.isFinite(Date.parse(d.circuitUntil))) return '熔断状态未知'
  if (d.circuitUntil && Date.parse(d.circuitUntil) > now) return '熔断中'
  if (!primary && !d.approvedFallback) return '未获候补批准'
  if (!d.capabilities?.includes('chat')) return '缺少 chat 能力'
  if (!d.tenantAllowlist?.length) return '未授权租户'
  if (tenant && !d.tenantAllowlist.includes(tenant)) return '该租户未获授权'
  if (d.providerEnabled !== true) return '提供方状态未知'
  return undefined
}

export function ModelComparison({ rows }: { rows: Deployment[] }) {
  const [input, setInput] = useState('1000'), [output, setOutput] = useState('500')
  const [sort, setSort] = useState<Sort>('cost'), [capability, setCapability] = useState('')
  const [logical, setLogical] = useState(''), [tenant, setTenant] = useState(''), [candidatesOnly, setCandidatesOnly] = useState(false)
  const models = [...new Set(rows.map(row => row.logicalModel))].sort()
  const model = models.includes(logical) ? logical : ''
  const group = rows.filter(d => !model || d.logicalModel === model)
  // The gateway returns every row in logical_model, priority, id order, including
  // disabled rows. Never promote a different primary after filtering by capability.
  const primaries = new Map<string, Deployment>()
  for (const row of group) if (!primaries.has(row.logicalModel)) primaries.set(row.logicalModel, row)
  const options = [...new Set(group.flatMap(r => r.capabilities ?? []))].sort()
  const current = options.includes(capability) ? capability : ''
  const tokensIn = input === '' ? NaN : Number(input), tokensOut = output === '' ? NaN : Number(output)
  const now = Date.now()
  const metrics = compareModels(group, tokensIn, tokensOut, sort, current).map(item => {
    const primary = primaries.get(item.d.logicalModel) === item.d
    return { ...item, primary, reason: scope(item.d, primary, tenant.trim(), now) }
  })
  const matching = metrics.filter(item => !item.reason)
  const displayed = candidatesOnly ? matching : metrics
  return <details className="lumo-analysis">
    <summary>对比模型费用、速度与成功率</summary>
    <div className="lumo-analysis-fields">
      <label>筛选逻辑模型<select value={model} onChange={e => { setLogical(e.target.value); setCapability('') }}>
        <option value="">全部逻辑模型</option>{models.map(name => <option key={name}>{name}</option>)}
      </select></label>
      <label>试算租户<input placeholder="留空查看全部租户" value={tenant} onChange={e => setTenant(e.target.value)} /></label>
      <label>需要能力<select value={current} onChange={e => setCapability(e.target.value)}>
        <option value="">全部能力</option>{options.map(c => <option key={c}>{c}</option>)}
      </select></label>
      <label>输入 tokens<input type="number" min={0} max={100000000} value={input} onChange={e => setInput(e.target.value)} /></label>
      <label>输出 tokens<input type="number" min={0} max={100000000} value={output} onChange={e => setOutput(e.target.value)} /></label>
      <label>对比顺序<select value={sort} onChange={e => setSort(e.target.value as Sort)}>
        <option value="cost">预计费用最低</option><option value="latency">观测延迟最低</option><option value="reliability">成功率最高</option>
      </select></label>
    </div>
    {(!validCount(tokensIn) || !validCount(tokensOut)) && <p role="alert">请输入 0 至 1 亿的整数。</p>}
    <label className="lumo-cluster-checkbox"><input type="checkbox" checked={candidatesOnly} onChange={e => setCandidatesOnly(e.target.checked)} />
      只看符合配置的部署（{matching.length} / {metrics.length}）</label>
    <small>按部署配置初筛，试算无需调用模型。实际准入还取决于提供方状态、请求能力、实时额度和预算。</small>
    {displayed.length ? <div className="lumo-analysis-table"><table aria-label="模型部署对比"><thead><tr>
      <th>模型与部署</th><th>配置初筛</th><th>单次估算</th><th>延迟</th><th>请求成功率</th><th>支持能力</th>
    </tr></thead>
      <tbody>{displayed.map(({ d, samples, cost, latency, reliability, primary, reason }) => <tr key={d.id}>
        <td><b>{d.actualModel}</b><small>{d.logicalModel} · {d.id}</small></td>
        <td data-label="配置初筛">{reason ?? '符合配置'}<small>{primary ? '优先级首位' : '非首位'} · {d.approvedFallback ? '允许候补' : '不参与候补'}</small></td>
        <td data-label="单次估算">{cost == null ? '—' : usd(cost)}<small>{validMetric(d.priceInPerMtok) && validMetric(d.priceOutPerMtok)
          ? '输入 ' + d.priceInPerMtok + ' · 输出 ' + d.priceOutPerMtok : '费率未知'}</small></td>
        <td data-label="延迟">{latency == null ? '—' : Math.round(latency) + ' ms'}</td>
        <td data-label="请求成功率">{reliability == null ? '暂无样本' : (reliability * 100).toFixed(1) + '%'}
          {samples > 0 && <small>成功 {d.outcomeSuccesses} / {samples} 次</small>}</td>
        <td data-label="支持能力">{d.capabilities?.join(' · ') || '未声明'}</td></tr>)}</tbody></table></div>
      : <p role="status">没有符合当前条件的部署，请调整租户、能力或模型筛选。</p>}
    <small>费率为美元 / 百万 tokens，单次费用按上方输入和输出数量试算，实际费用以结算记录为准。</small>
    <small>成功率按部署累计请求计算。质量优先会对样本做平滑处理，延迟取成功请求的平滑观测值。调整对比顺序不会更改路由。</small>
  </details>
}
