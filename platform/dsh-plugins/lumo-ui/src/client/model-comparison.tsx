import { useState } from 'react'
import type { Deployment } from './model-operations-panel.tsx'
import './workbench-analysis.css'

type Sort = 'latency' | 'cost' | 'reliability'
export function compareModels(rows: Deployment[], input: number, output: number, sort: Sort, capability: string) {
  const valid = [input, output].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100_000_000)
  return rows.filter(d => !capability || d.capabilities?.includes(capability)).map(d => {
    const success = d.outcomeSuccesses, failure = d.outcomeFailures
    const samples = success != null && failure != null && [success, failure].every(n => Number.isSafeInteger(n) && n >= 0)
      ? success + failure : 0
    const cost = valid ? (input * d.priceInPerMtok + output * d.priceOutPerMtok) / 1e6 : undefined
    const latency = d.latencyMs
    const reliability = samples ? success! / samples : undefined
    const score = sort === 'reliability' ? (reliability == null ? Infinity : -reliability) : (sort === 'cost' ? cost : latency) ?? Infinity
    return { d, samples, cost, latency, reliability, score }
  }).sort((a,b) => a.score - b.score || a.d.id.localeCompare(b.d.id))
}

export function ModelComparison({ rows }: { rows: Deployment[] }) {
  const [input,setInput] = useState('1000'), [output,setOutput] = useState('500')
  const [sort,setSort] = useState<Sort>('cost'), [capability,setCapability] = useState('')
  const options = [...new Set(rows.flatMap(r => r.capabilities ?? []))].sort()
  const current = options.includes(capability) ? capability : ''
  const metrics = compareModels(rows, input === '' ? NaN : Number(input), output === '' ? NaN : Number(output), sort, current)
  return <details className="lumo-analysis">
    <summary>对比模型费用、速度与成功率</summary>
    <div className="lumo-analysis-fields">
      <label>输入 tokens<input type="number" min={0} max={100000000} value={input} onChange={e => setInput(e.target.value)} /></label>
      <label>输出 tokens<input type="number" min={0} max={100000000} value={output} onChange={e => setOutput(e.target.value)} /></label>
      <label>需要能力<select value={current} onChange={e => setCapability(e.target.value)}><option value="">全部能力</option>{options.map(c=><option key={c}>{c}</option>)}</select></label>
      <label>对比顺序<select value={sort} onChange={e=>setSort(e.target.value as Sort)}><option value="cost">预计费用最低</option><option value="latency">观测延迟最低</option><option value="reliability">成功率最高</option></select></label>
    </div>
    {metrics.some(r => r.cost === undefined) && <p role="alert">请输入 0 至 1 亿的整数。</p>}
    <div className="lumo-analysis-table"><table><thead><tr><th>模型与部署</th><th>预计美元</th><th>延迟</th><th>成功率</th><th>支持能力</th></tr></thead>
      <tbody>{metrics.map(({d,samples,cost,latency,reliability})=><tr key={d.id}>
        <td>{d.actualModel}<small>{d.id} · {!d.enabled ? '停用' : !d.healthy ? '不可用' : d.circuitUntil && Date.parse(d.circuitUntil)>Date.now() ? '熔断中' : '启用'}</small></td>
        <td>{cost == null ? '—' : '$'+cost.toFixed(6)}</td><td>{latency == null ? '—' : Math.round(latency)+' ms'}</td>
        <td>{reliability == null ? '暂无样本' : (reliability*100).toFixed(1)+'%'}<small>{samples} 次</small></td>
        <td>{d.capabilities?.join(' · ') || '未声明'}</td></tr>)}</tbody></table></div>
    <small>按当前费率估算单次费用。成功率按部署累计记录的网关结果计算，延迟为平滑观测值。仅供比较，实际调用仍受租户权限和路由策略约束。</small>
  </details>
}
