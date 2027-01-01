import { useEffect, useMemo, useState, type FormEvent } from 'react'

export interface TokenUsagePanelProps {
  /** The parent must derive this from the authenticated account roles. */
  platformAdmin: boolean
  realm?: string | undefined
}

interface UsageMeasure {
  tokens: number
  cost_usd: number
  records?: number
  zero_cost_records?: number
}

interface DailyUsage extends UsageMeasure {
  day: string
}

interface ModelUsage extends UsageMeasure {
  model: string
}

interface UserUsage extends UsageMeasure {
  user_id: string
}

interface ProjectUsage extends UsageMeasure {
  project_id: string
}

interface AgentUsage extends UsageMeasure {
  agent_id: string
  realm?: string
}

interface Rankings {
  top_models: ModelUsage[]
  top_users: UserUsage[]
  top_projects: ProjectUsage[]
  top_agents?: AgentUsage[]
}

interface TokenUsageResponse extends Rankings {
  realm?: string
  from: string
  to: string
  totals: UsageMeasure
  daily: DailyUsage[]
  by_cost?: Rankings
}

interface DateRange {
  from: string
  to: string
}

const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 })
const compactNumberFormat = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 })
const usdFormat = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 })
const percentFormat = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 })

function initialRange(): Pick<DateRange, 'from' | 'to'> {
  const now = new Date()
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const from = new Date(to.getTime() - 29 * 86_400_000)
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) }
}

function validRange(from: string, to: string): string | undefined {
  const parse = (value: string): number | undefined => {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return undefined
    const [year, month, day] = value.split('-').map(Number)
    const date = new Date(Date.UTC(year!, month! - 1, day!))
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month! - 1 || date.getUTCDate() !== day) return undefined
    return date.getTime()
  }
  const start = parse(from)
  const end = parse(to)
  if (start === undefined || end === undefined) return '请选择有效的起止日期。'
  if (end < start) return '结束日期不能早于开始日期。'
  if ((end - start) / 86_400_000 + 1 > 90) return '一次最多查询 90 天，请缩短日期范围。'
  return undefined
}

function responseError(body: unknown, fallback: string): string {
  if (typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string') return body.error
  return fallback
}

function isUsageMeasure(value: unknown): value is UsageMeasure {
  if (!value || typeof value !== 'object') return false
  const { tokens, cost_usd, records, zero_cost_records } = value as Partial<UsageMeasure>
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  return count(tokens) && typeof cost_usd === 'number' && Number.isFinite(cost_usd) && cost_usd >= 0
    && (records === undefined || (count(records) && (records > 0 || (tokens === 0 && cost_usd === 0))))
    && (zero_cost_records === undefined || (count(zero_cost_records) && records !== undefined && zero_cost_records <= records))
}

function validRankings(value: Partial<Rankings>, realm: string | undefined) {
  const validRows = <T,>(rows: T[] | undefined, label: (row: T) => boolean) =>
    Array.isArray(rows) && rows.length <= 10 && rows.every(row => isUsageMeasure(row) && label(row))
  return validRows(value.top_models, row => typeof row.model === 'string')
    && validRows(value.top_users, row => typeof row.user_id === 'string')
    && validRows(value.top_projects, row => typeof row.project_id === 'string')
    && (value.top_agents === undefined || validRows(value.top_agents, row => typeof row.agent_id === 'string'
      && (row.realm === undefined || typeof row.realm === 'string') && (realm === undefined || realm === row.realm)))
}

function tokenUsageResponse(body: unknown, range: DateRange): TokenUsageResponse | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const value = body as Partial<TokenUsageResponse>
  if (value.from !== range.from || value.to !== range.to) return undefined
  if (!isUsageMeasure(value.totals)) return undefined
  const days = value.daily
  if (!Array.isArray(days) || days.length > 90 || !days.every((row, i) => typeof row?.day === 'string' &&
      row.day >= range.from && row.day <= range.to && !validRange(row.day, row.day) &&
      (!i || row.day > days[i - 1]!.day) && isUsageMeasure(row))) return undefined
  if (!validRankings(value, value.realm) || (value.by_cost !== undefined && (!value.by_cost || !validRankings(value.by_cost, value.realm)))) return undefined
  return value as TokenUsageResponse
}

function formatTokens(value: number): string {
  return numberFormat.format(value)
}

function formatCompact(value: number): string {
  return compactNumberFormat.format(value)
}

function formatUSD(value: number): string {
  if (!Number.isFinite(value)) return '—'
  return value > 0 && value < 0.000001 ? '<' + usdFormat.format(0.000001) : usdFormat.format(value)
}

function perMillion({ tokens, cost_usd, zero_cost_records }: UsageMeasure) {
  return tokens > 0 && cost_usd > 0 && !zero_cost_records ? formatUSD(cost_usd / tokens * 1_000_000) : '—'
}

function share(amount: number, total: number) {
  if (total <= 0 || amount > total + 0.0000001) return '—'
  return amount > 0 && amount / total < 0.001 ? '<0.1%' : percentFormat.format(amount / total)
}

function TrendChart({
  title,
  days,
  valueOf,
  formatValue,
  tone,
}: {
  title: string
  days: DailyUsage[]
  valueOf: (day: DailyUsage) => number
  formatValue: (value: number) => string
  tone: 'tokens' | 'cost'
}) {
  const values = days.map(day => Math.max(0, valueOf(day)))
  const max = Math.max(0, ...values) || 1
  const points = values.map((value, index) => {
    const x = values.length <= 1 ? 380 : 24 + (index / (values.length - 1)) * 712
    const y = 166 - (value / max) * 126
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  const current = values.reduce((sum, value) => sum + value, 0)
  const labelIndices = [...new Set(days.length <= 1 ? [0] : [0, Math.floor((days.length - 1) / 2), days.length - 1])]
  const labels = labelIndices.flatMap(index => days[index] === undefined ? [] : [{ day: days[index]!, index }])
  const color = tone === 'tokens' ? 'var(--tu-blue)' : 'var(--lumo-cyan)'
  const areaPoints = points.length > 1 ? `24,166 ${points.join(' ')} 736,166` : ''

  return <article className="lumo-token-usage-chart-card">
    <div className="lumo-token-usage-chart-heading"><span>{title}</span><strong>{days.length ? formatValue(current) : '—'}</strong></div>
    {days.length === 0 ? <div className="lumo-token-usage-chart-empty">暂无趋势数据</div> : <>
      <svg className="lumo-token-usage-chart" viewBox="0 20 760 160" role="img" aria-label={`${title}趋势`} preserveAspectRatio="none">
        {[40, 82, 124, 166].map(y => <line key={y} x1="24" x2="736" y1={y} y2={y} stroke="var(--tu-line)" strokeWidth="1" />)}
        {areaPoints && <polygon points={areaPoints} fill={color} fillOpacity="0.09" />}
        <polyline points={points.join(' ')} fill="none" stroke={color} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
        {days.length <= 30 ? points.map((point, index) => {
          const [cx, cy] = point.split(',')
          return <circle key={days[index]!.day} cx={cx} cy={cy} r="3" fill={color} stroke="var(--lumo-panel)" strokeWidth="2" />
        }) : null}
      </svg>
      <div className="lumo-token-usage-chart-days">
        {labels.map(({ day, index }) => <span key={day.day} style={{ left: (days.length === 1 ? 50 : 100 * index / (days.length - 1)) + '%' }}>{day.day.slice(5)}</span>)}
      </div>
      <div className="lumo-token-usage-chart-legend"><i style={{ background: color }} />每日合计 · UTC</div>
    </>}
  </article>
}

function TopList<T extends UsageMeasure>({
  title,
  rows,
  labelOf,
  totals,
  byCost,
}: {
  title: string
  rows: T[]
  labelOf: (row: T) => string
  totals: UsageMeasure
  byCost: boolean
}) {
  const amount = (row: UsageMeasure) => byCost ? row.cost_usd : row.tokens
  const max = Math.max(0, ...rows.map(amount)) || 1
  return <section className="lumo-token-usage-ranking">
    <header><h3>{title}</h3><span>{byCost ? '费用' : 'Token'} Top 10</span></header>
    {rows.length === 0 ? <p className="lumo-token-usage-empty">暂无 token 用量</p> : <ol>
      {rows.map((row, index) => <li key={`${labelOf(row)}-${index}`}>
        <div className="lumo-token-usage-rank-line">
          <span className="lumo-token-usage-rank">{String(index + 1).padStart(2, '0')}</span>
          <b title={labelOf(row)}>{labelOf(row) || '未命名'}</b>
          <strong>{byCost ? formatUSD(row.cost_usd) : formatCompact(row.tokens)}</strong>
        </div>
        <div className="lumo-token-usage-rank-track"><i style={{ width: `${amount(row) / max * 100}%` }} /></div>
        <small>{formatTokens(row.tokens)} tokens{byCost ? null : ` · ${formatUSD(row.cost_usd)}`}{row.records === undefined ? null : ` · ${formatTokens(row.records)} 条`}</small>
        <small>费用占比 {share(row.cost_usd, totals.cost_usd)} · 每百万 {perMillion(row)}</small>
      </li>)}
    </ol>}
  </section>
}

function DailyBreakdown({ days }: { days: DailyUsage[] }) {
  if (days.length === 0) return null
  return <details className="lumo-token-usage-days">
    <summary>查看每日明细</summary>
    <div className="lumo-token-usage-scroll" tabIndex={0} role="region" aria-label="每日明细">
      <table>
        <thead><tr><th scope="col">日期（UTC）</th><th scope="col">Tokens</th><th scope="col">估算费用</th><th scope="col">每百万 Token</th><th scope="col">记录数</th></tr></thead>
        <tbody>{[...days].reverse().map(day => <tr key={day.day}>
          <th scope="row">{day.day}</th><td data-label="Tokens">{formatTokens(day.tokens)}</td>
          <td data-label="估算费用">{formatUSD(day.cost_usd)}</td><td data-label="每百万 Token">{perMillion(day)}</td>
          <td data-label="记录数">{day.records === undefined ? '—' : formatTokens(day.records)}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </details>
}

function UsageBreakdown({ data, platformAdmin }: { data: TokenUsageResponse; platformAdmin: boolean }) {
  const [order, setOrder] = useState('cost')
  const byCost = data.by_cost !== undefined && order === 'cost'
  const rows = byCost ? data.by_cost! : data
  const totals = data.totals
  const main = data.by_cost?.top_models[0]
  const agentName = (row: AgentUsage) => (platformAdmin ? (row.realm || '未归属租户') + ' / ' : '') + (row.agent_id || '未标注 Agent')
  const props = { byCost, totals }
  return <section className="lumo-token-usage-analysis" aria-label="费用分析">
    <div className="lumo-token-usage-analysis-head">
      <h3>费用分析</h3>
      {data.by_cost ? <label>排行依据 <select value={order} onChange={event => setOrder(event.target.value)}>
        <option value="cost">估算费用</option><option value="tokens">Token 用量</option>
      </select></label> : null}
    </div>
    <div className="lumo-token-usage-foot">
      {main && main.cost_usd > 0 ? <div>费用最高的模型为 <b>{main.model || '未标注模型'}</b>，占区间费用 {share(main.cost_usd, totals.cost_usd)}，占 Token {share(main.tokens, totals.tokens)}。{main.tokens > 0 && !totals.zero_cost_records && main.cost_usd * totals.tokens > totals.cost_usd * main.tokens
        ? '该模型的单位成本高于区间平均值，可优先核对输入输出比例与路由费率。' : null}</div> : null}
      每百万 Token 成本由入账金额和用量折算。各榜单独立统计，占比分母为整个区间，榜单之间不能相加。
      {totals.zero_cost_records ? <div>有 {formatTokens(totals.zero_cost_records)} 条用量记录的入账金额为零。相关单位成本暂不展示，请核对计量与费率。</div> : null}
      {!data.by_cost || !rows.top_agents ? <div>当前台账未提供完整的费用排行或 Agent 明细。</div> : null}
    </div>
    <div className="lumo-token-usage-rankings">
      <TopList {...props} title="模型消耗" rows={rows.top_models} labelOf={row => row.model || 'unknown'} />
      {rows.top_agents ? <TopList {...props} title="Agent 消耗" rows={rows.top_agents} labelOf={agentName} /> : null}
      <TopList {...props} title="用户消耗" rows={rows.top_users} labelOf={row => row.user_id} />
      <TopList {...props} title="项目消耗" rows={rows.top_projects} labelOf={row => row.project_id} />
    </div>
  </section>
}

const styles = `
.lumo-token-usage{--tu-ink:var(--lumo-ink,#202938);--tu-muted:var(--lumo-muted,#788395);--tu-line:var(--lumo-line,#e8ecf2);--tu-blue:var(--lumo-mint,#4267d5);display:grid;gap:18px;color:var(--tu-ink);font:inherit}
.lumo-token-usage *{box-sizing:border-box}
.lumo-token-usage-shell{padding:22px;border:1px solid var(--tu-line);border-radius:10px;background:var(--lumo-panel,#fff);box-shadow:none}
.lumo-token-usage-head{display:flex;align-items:flex-start;justify-content:space-between;gap:18px}
.lumo-token-usage-head h2{margin:2px 0 5px;font-size:20px;letter-spacing:-.025em}
.lumo-token-usage-head p{margin:0;color:var(--tu-muted);font-size:12px;line-height:1.55}
.lumo-token-usage-kicker{color:var(--tu-muted);font-size:12px;font-weight:750;letter-spacing:.12em;text-transform:uppercase}
.lumo-token-usage-scope{display:inline-flex;align-items:center;gap:7px;margin-top:11px;color:var(--tu-muted);font-size:12px}
.lumo-token-usage-scope i{width:7px;height:7px;border-radius:50%;background:var(--lumo-cyan,#219778);corner-shape:round}
.lumo-token-usage-controls{display:flex;align-items:flex-end;gap:8px;flex-wrap:wrap}
.lumo-token-usage-controls label{display:grid;gap:5px;color:var(--tu-muted);font-size:12px;font-weight:650}
.lumo-token-usage-controls input{width:100%;min-height:36px;padding:0 10px;border:1px solid var(--tu-line);border-radius:9px;background:var(--lumo-bg,#fff);color:var(--tu-ink);font:inherit;font-size:12px}
.lumo-token-usage-controls button{min-height:36px;padding:0 14px;border:0;border-radius:9px;background:var(--tu-blue);color:var(--lumo-bg,#fff);font:inherit;font-size:12px;font-weight:700;cursor:pointer}
.lumo-token-usage-controls button:hover{background:var(--lumo-accent-hover,#3457bd)}
.lumo-token-usage-controls button:disabled{opacity:.56;cursor:wait}
.lumo-token-usage-alert{padding:11px 13px;border:1px solid var(--lumo-danger,#f0d4d1);border-radius:10px;background:var(--lumo-bg,#fff);color:var(--tu-muted);font-size:12px}
.lumo-token-usage-alert.info{border-color:var(--tu-line);background:var(--lumo-bg,#f7f9fc);color:var(--tu-muted)}
.lumo-token-usage-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(170px,100%),1fr));gap:11px}
.lumo-token-usage-metric{min-width:0;padding:16px;border:1px solid var(--tu-line);border-radius:8px;background:var(--lumo-bg,#fff)}
.lumo-token-usage-metric span{display:block;color:var(--tu-muted);font-size:12px}
.lumo-token-usage-metric strong{display:block;margin:8px 0 4px;font-size:clamp(20px,2.2vw,28px);line-height:1.1;letter-spacing:-.04em;font-variant-numeric:tabular-nums}
.lumo-token-usage-metric small{color:var(--tu-muted);font-size:12px}
.lumo-token-usage-charts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:11px}
.lumo-token-usage-chart-card{min-width:0;padding:15px 16px 11px;border:1px solid var(--tu-line);border-radius:8px;background:var(--lumo-bg,#fff)}
.lumo-token-usage-chart-heading{display:flex;justify-content:space-between;gap:10px;align-items:center;font-size:12px;color:var(--tu-muted)}
.lumo-token-usage-chart-heading strong{color:var(--tu-ink);font-size:15px;font-variant-numeric:tabular-nums}
.lumo-token-usage-chart{display:block;width:100%;height:145px;margin-top:8px;overflow:visible}
.lumo-token-usage-chart-days{position:relative;margin:0 3.16%;height:23px;font-size:11px;color:var(--tu-muted)}
.lumo-token-usage-chart-days span{position:absolute;transform:translateX(-50%);white-space:nowrap}
.lumo-token-usage-chart-days span:first-child:not(:only-child){transform:none}
.lumo-token-usage-chart-days span:last-child:not(:only-child){transform:translateX(-100%)}
.lumo-token-usage-days{min-width:0;font-size:12px;container-type:inline-size}
.lumo-token-usage-days summary{cursor:pointer;font-weight:650;width:fit-content}
.lumo-token-usage-scroll{max-height:260px;overflow:auto;margin-top:10px}
.lumo-token-usage-scroll table{width:100%;border-spacing:0;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
.lumo-token-usage-scroll :is(th,td){padding:8px;border-bottom:1px solid var(--tu-line)}
.lumo-token-usage-scroll thead th{position:sticky;top:0;background:var(--lumo-bg);color:var(--tu-muted)}
.lumo-token-usage-scroll th:first-child{text-align:left}
@container (max-width:460px){
  .lumo-token-usage-scroll thead{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
  .lumo-token-usage-scroll :is(table,tbody){display:block}
  .lumo-token-usage-scroll tbody tr{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;padding:8px;border-bottom:1px solid var(--tu-line);text-align:left;white-space:normal;overflow-wrap:anywhere}
  .lumo-token-usage-scroll tbody :is(td,th){padding:0;border:0}
  .lumo-token-usage-scroll tbody th{grid-column:1/-1}
  .lumo-token-usage-scroll td::before{display:block;content:attr(data-label);color:var(--tu-muted)}
}
.lumo-token-usage-chart-legend{display:flex;align-items:center;gap:6px;color:var(--tu-muted);font-size:12px}
.lumo-token-usage-chart-legend i{width:7px;height:7px;border-radius:50%;corner-shape:round}
.lumo-token-usage-chart-empty{display:grid;place-items:center;height:145px;color:var(--tu-muted);font-size:12px}
.lumo-token-usage-analysis{display:grid;gap:10px;min-width:0}
.lumo-token-usage-analysis-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.lumo-token-usage-analysis-head h3{margin:0;font-size:15px}
.lumo-token-usage-analysis-head label{color:var(--tu-muted);font-size:12px}
.lumo-token-usage-analysis-head select{font:inherit;color:var(--tu-ink);background:var(--lumo-bg);border:1px solid var(--tu-line);padding:7px;border-radius:7px}
.lumo-token-usage-foot,.lumo-token-usage-metric strong,.lumo-token-usage-ranking small,.lumo-token-usage-chart-heading strong{overflow-wrap:anywhere}
.lumo-token-usage-rankings{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:11px}
.lumo-token-usage-ranking{min-width:0;padding:15px 16px;border:1px solid var(--tu-line);border-radius:8px;background:var(--lumo-bg,#fff)}
.lumo-token-usage-ranking header{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px}
.lumo-token-usage-ranking h3{margin:0;font-size:12px}
.lumo-token-usage-ranking header span{color:var(--tu-muted);font-size:12px}
.lumo-token-usage-ranking ol{display:grid;gap:11px;margin:0;padding:0;list-style:none}
.lumo-token-usage-rank-line{display:grid;grid-template-columns:24px minmax(0,1fr) auto;align-items:center;gap:6px}
.lumo-token-usage-rank{color:var(--tu-muted);font-size:12px;font-variant-numeric:tabular-nums}
.lumo-token-usage-rank-line b{overflow:hidden;color:var(--tu-ink);font-size:12px;font-weight:650;text-overflow:ellipsis;white-space:nowrap}
.lumo-token-usage-rank-line strong{font-size:12px;font-variant-numeric:tabular-nums}
.lumo-token-usage-rank-track{height:3px;margin:6px 0 4px 30px;overflow:hidden;border-radius:9px;background:var(--lumo-panel-raised,#eef1f6)}
.lumo-token-usage-rank-track i{display:block;height:100%;border-radius:inherit;background:var(--tu-blue)}
.lumo-token-usage-ranking small{display:block;margin-left:30px;color:var(--tu-muted);font-size:12px;font-variant-numeric:tabular-nums}
.lumo-token-usage-ranking small span{padding:0 3px;color:var(--tu-muted)}
.lumo-token-usage-empty{margin:18px 0;color:var(--tu-muted);font-size:12px;text-align:center}
.lumo-token-usage-foot{color:var(--tu-muted);font-size:12px;line-height:1.5}
@media(max-width:900px){.lumo-token-usage-head{flex-direction:column}.lumo-token-usage-controls{width:100%}.lumo-token-usage-rankings{grid-template-columns:1fr 1fr}}
@media(max-width:620px){.lumo-token-usage-shell{padding:15px}.lumo-token-usage-metrics,.lumo-token-usage-charts,.lumo-token-usage-rankings{grid-template-columns:1fr}.lumo-token-usage-controls{display:grid;grid-template-columns:1fr 1fr}.lumo-token-usage-controls button{grid-column:1/-1}.lumo-token-usage-chart{height:125px}}
`

export function TokenUsagePanel(props: TokenUsagePanelProps) {
  // Clear data during render when the authenticated scope changes.
  return <TokenReport key={JSON.stringify([props.platformAdmin, props.realm])} {...props} />
}

function TokenReport({ platformAdmin, realm }: TokenUsagePanelProps) {
  const allowed = platformAdmin || Boolean(realm)
  const scope = platformAdmin ? '平台' : '本租户'
  const initial = useMemo(initialRange, [])
  const [draftFrom, setDraftFrom] = useState(initial.from)
  const [draftTo, setDraftTo] = useState(initial.to)
  const [requestRange, setRequestRange] = useState<DateRange>(initial)
  const [data, setData] = useState<TokenUsageResponse | null>(null)
  const [loading, setLoading] = useState(allowed)
  const [error, setError] = useState('')
  const [rangeError, setRangeError] = useState('')
  const [refreshVersion, setRefreshVersion] = useState(0)

  useEffect(() => {
    if (!allowed) {
      setLoading(false)
      setData(null)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    setError('')
    setData(null)
    const query = new URLSearchParams({ from: requestRange.from, to: requestRange.to })
    void fetch(`/lumo/api/ops/token-usage?${query.toString()}`, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    }).then(async response => {
      const text = await response.text()
      let body: unknown = null
      try { body = text === '' ? null : JSON.parse(text) as unknown } catch { body = text }
      if (!response.ok) throw new Error(responseError(body, `用量查询失败 (${response.status})`))
      const parsed = tokenUsageResponse(body, requestRange)
      if (parsed === undefined) throw new Error('用量接口返回了无效数据。')
      if (!platformAdmin && parsed.realm !== realm) throw new Error('无法确认当前租户的用量范围。')
      if (platformAdmin && parsed.realm) throw new Error('无法确认平台用量范围。')
      if (!controller.signal.aborted) setData(parsed)
    }).catch(reason => {
      if (controller.signal.aborted) return
      setError(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [allowed, realm, platformAdmin, requestRange, refreshVersion])

  const handleRefresh = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const issue = validRange(draftFrom, draftTo)
    setRangeError(issue ?? '')
    if (issue !== undefined) return
    setRequestRange({ from: draftFrom, to: draftTo })
    setRefreshVersion(value => value + 1)
  }

  return <section className="lumo-token-usage lumo-token-usage-shell" aria-labelledby="lumo-token-usage-title">
    <style>{styles}</style>
    <div className="lumo-token-usage-head">
      <div>
        <span className="lumo-token-usage-kicker">{scope}用量监测</span>
        <h2 id="lumo-token-usage-title">Token 用量</h2>
        <p>按模型、Agent、用户和项目查看 LLM Token 消耗与估算费用。</p>
        <span className="lumo-token-usage-scope"><i />{scope}统计 · UTC 日 · 最多 90 天</span>
      </div>
      <form className="lumo-token-usage-controls" onSubmit={handleRefresh}>
        <label>开始日期<input type="date" value={draftFrom} max={draftTo} disabled={!allowed} onChange={event => setDraftFrom(event.currentTarget.value)} /></label>
        <label>结束日期<input type="date" value={draftTo} min={draftFrom} disabled={!allowed} onChange={event => setDraftTo(event.currentTarget.value)} /></label>
        <button type="submit" disabled={!allowed || loading}>{loading ? '正在读取…' : '刷新数据'}</button>
      </form>
    </div>

    {!allowed ? <div className="lumo-token-usage-alert info" role="status">仅租户或平台管理员可查看用量。</div> : null}
    {rangeError ? <div className="lumo-token-usage-alert" role="alert">{rangeError}</div> : null}
    {error ? <div className="lumo-token-usage-alert" role="alert">{error}</div> : null}

    {allowed ? <>
      {loading && data === null ? <div className="lumo-token-usage-alert info" role="status">正在载入{scope}用量…</div> : null}
      {data === null ? null : data.totals.records === 0 ? <p role="status">区间内没有已入账的模型用量。尚未结算的请求不会显示在此处。</p> : <>
        <div className="lumo-token-usage-metrics" aria-live="polite">
          <article className="lumo-token-usage-metric"><span>区间 Tokens</span><strong>{formatTokens(data.totals.tokens)}</strong><small>{data.from} 至 {data.to}</small></article>
          <article className="lumo-token-usage-metric"><span>估算费用</span><strong>{formatUSD(data.totals.cost_usd)}</strong><small>每百万 Token {perMillion(data.totals)}</small></article>
          <article className="lumo-token-usage-metric"><span>计量记录</span><strong>{data.totals.records === undefined ? '—' : formatTokens(data.totals.records)}</strong><small>{data.totals.records === undefined ? '台账未返回记录数' : '一次请求可能产生多条记录'}</small></article>
          <article className="lumo-token-usage-metric"><span>有用量日期</span><strong>{data.daily.length ? `${data.daily.filter(day => day.tokens > 0).length} 天` : '—'}</strong><small>展示范围内的 UTC 自然日</small></article>
        </div>
        <div className="lumo-token-usage-charts">
          <TrendChart title="每日 Token" days={data.daily} valueOf={day => day.tokens} formatValue={formatCompact} tone="tokens" />
          <TrendChart title="每日估算费用" days={data.daily} valueOf={day => day.cost_usd} formatValue={formatUSD} tone="cost" />
        </div>
        <DailyBreakdown days={data.daily} />
        <UsageBreakdown data={data} platformAdmin={platformAdmin} />
      </>}
      <footer className="lumo-token-usage-foot">{platformAdmin ? '平台统计包含未归属租户的历史记录。' : '仅统计归属当前租户的记录。'}仅包含已经入账的模型用量，未计量或入账为零均不代表免费。</footer>
    </> : null}
  </section>
}

export default TokenUsagePanel
