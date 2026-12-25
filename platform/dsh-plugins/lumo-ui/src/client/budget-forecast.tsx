import { useState } from 'react'
import { budgetState } from '../../../../shared/seam-contracts/budget-policy.ts'
import './workbench-analysis.css'

type Balance = { total: number; remaining: number; overdraft: number; softLimit: number | null }
const states = { within:'预计在预算内', soft:'将触及软限额', overdraft:'将进入透支区间', hard:'达到或超过硬上限' }

export function forecastTokens({total,remaining,overdraft,softLimit}: Balance, daily: number, days: number) {
  const use = daily * days, after = remaining - use
  const threshold = softLimit ?? total
  if (![daily,days].every(n => Number.isSafeInteger(n) && n > 0) || days > 365 ||
    ![total,overdraft,threshold,total+overdraft,remaining,remaining+overdraft,use,after,total-after].every(Number.isSafeInteger)
    || total < 0 || overdraft < 0 || threshold < 0 || threshold > total || remaining > total) return
  const daysLeft = Math.max(0, Math.floor((remaining + overdraft) / daily))
  const state = budgetState(total - after, {budget: total, softLimit: threshold, overdraft})
  return { use, after, daysLeft, state: states[state] }
}

export function BudgetForecast(balance: Balance) {
  const [daily, setDaily] = useState(''), [days,setDays] = useState('7')
  const f = forecastTokens(balance, Number(daily), Number(days))
  return <details className="lumo-analysis">
    <summary>预测项目可用天数</summary>
    <div className="lumo-analysis-fields">
      <label>预计日用量（tokens）<input type="number" min={1} value={daily} onChange={e=>setDaily(e.target.value)} /></label>
      <label>预测天数<input type="number" min={1} max={365} value={days} onChange={e=>setDays(e.target.value)} /></label>
    </div>
    {f ? <output>预计消耗 {f.use.toLocaleString()} tokens，{f.after < -balance.overdraft
      ? '超出可用额度 '+(-balance.overdraft-f.after).toLocaleString()
      : f.after < 0 ? '期末透支 '+(-f.after).toLocaleString() : '期末剩余 '+f.after.toLocaleString()}。{f.state}，计入透支后可维持 {f.daysLeft.toLocaleString()} 个完整日。</output> :
      daily && <p role="alert">请输入有效日用量和 1 至 365 的整数天数。</p>}
    <small>以当前余额和输入的每日用量试算，假定期间不重置、不追加预算。不会修改项目额度。</small>
  </details>
}
