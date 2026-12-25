import { useEffect, useState } from 'react'
import type { Actor } from './project-plan.ts'
import type { PortfolioSummary } from './project-portfolio.tsx'
import { ActivityIcon, DownIcon } from './chat-icons.tsx'

// Host origin alone cannot distinguish multiple clusters behind one desktop BFF.
// A legacy BFF without an environment fingerprint gets memory-only simulations.
export function portfolioScope(actor: Actor, environment: string | undefined, all: boolean, rows: PortfolioSummary[]) {
  if (!environment || !actor.realm || !actor.userId || !rows.length) return
  return JSON.stringify([location.origin,environment,actor.realm,actor.userId,all,rows.map(row=>row.id).sort()])
}

interface Sample { day: string; count: number; done: number; risks: number; queued: number }
const time = (day:string) => Date.parse(day+'T00:00:00Z')
const key = (scope:string) => 'lumo.portfolio.trend.v1:'+scope

// Keep a daily closing observation for at most 14 calendar days, without
// inventing values for days the user did not open the portfolio.
export function portfolioHistory(scope: string, rows: PortfolioSummary[], date: Date) {
  const id = key(scope)
  const current: Sample = {day:date.toISOString().slice(0,10),count:0,done:0,risks:0,queued:0}
  for (const row of rows) {
    if (row.unavailable || row.limited) {
      try { localStorage.removeItem(id) } catch { /* Storage may be disabled. */ }
      return []
    }
    current.count += row.count
    current.done += row.done
    current.risks += row.risks
    for (const item of row.assignments) if (item.queued) current.queued++
  }
  let points:Sample[] = []
  try {
    const raw = localStorage.getItem(id)
    const previous: unknown = raw && raw.length < 8192 ? JSON.parse(raw) : []
    if (Array.isArray(previous) && previous.length <= 14) {
      const seen = new Set<string>()
      for (const item of previous) {
        if (!item || typeof item.day !== 'string' || !/^\d{4}-\d\d-\d\d$/u.test(item.day)
          || !Number.isFinite(time(item.day)) || new Date(time(item.day)).toISOString().slice(0,10) !== item.day
          || seen.has(item.day) || item.day >= current.day
          || time(current.day)-time(item.day) >= 14*86400000
          || ![item.count,item.done,item.risks,item.queued].every(n=>Number.isSafeInteger(n) && n>=0)
          || item.done+item.risks > item.count || item.queued > item.count) continue
        seen.add(item.day)
        points.push({day:item.day,count:item.count,done:item.done,risks:item.risks,queued:item.queued})
      }
    }
  } catch { points = [] }
  points.sort((a,b)=>a.day.localeCompare(b.day))
  points.push(current)
  try { localStorage.setItem(id,JSON.stringify(points)) } catch { return undefined }
  return points
}

const diff = (delta:number) => delta === 0 ? '持平' : (delta > 0 ? '+' : '')+delta

export function PortfolioTrend({storage,rows}:{storage:string;rows:PortfolioSummary[]}) {
  const [samples,setSamples] = useState<Sample[] | undefined>([])
  const [error,setError] = useState('')
  useEffect(()=>{
    setSamples(portfolioHistory(storage,rows,new Date()))
    setError('')
  },[storage,rows])
  if (rows.some(r=>r.unavailable || r.limited)) return <small>当前范围存在受限或不可用项目，已暂停历史对比。</small>
  if (!samples) return <small>浏览器存储不可用，本次未记录组合趋势。</small>
  const last = samples.at(-1), before = samples.at(-2)
  const clear = ()=>{
    try { localStorage.removeItem(key(storage)); setSamples([]); setError('') }
    catch { setError('无法清除本机记录，请检查浏览器存储权限。') }
  }
  return <details className="pf-panel">
    <summary className="pf-heading"><ActivityIcon /><span>项目组合趋势</span>
      {last && before ? <small>较 {before.day.slice(5)} · 已验收 {diff(last.done-before.done)} · 待处理 {diff(last.risks-before.risks)}</small> : null}
      <DownIcon />
    </summary>
    <div className="pf-trend">
      <small>本机近 14 天的可见任务数量。每天按 UTC 保留该组合最后一次读取结果，未访问的日期留空。</small>
      {last ? <table aria-label="项目组合每日记录">
        <thead><tr><th scope="col">日期</th><th scope="col">任务</th><th scope="col">已验收</th><th scope="col">待处理</th><th scope="col">排队</th></tr></thead>
        <tbody>{samples.slice().reverse().map(item=><tr key={item.day}>
          <th scope="row"><time dateTime={item.day}>{item.day.slice(5)}</time></th>
          <td>{item.count}</td><td>{item.done}</td><td>{item.risks}</td><td>{item.queued}</td>
        </tr>)}</tbody>
      </table> : <small>暂无记录。下次刷新后开始记录。</small>}
      {last ? <button type="button" onClick={clear}>清除本组合历史</button> : null}
      {error ? <small role="alert">{error}</small> : null}
    </div>
  </details>
}
