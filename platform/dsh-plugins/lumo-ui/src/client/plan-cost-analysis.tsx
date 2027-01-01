import { useState } from 'react'
import { ActivityIcon, DownIcon, NextIcon } from './chat-icons.tsx'
import { costSources, type CostAnalysis } from './delivery-costs.ts'
import { money, runLabel } from './project-plan.ts'

const price = (usd: number | null) => money(usd ?? undefined)
const units = (tokens: number | null) => tokens === null ? 'Token 未上报' : tokens.toLocaleString('zh-CN') + ' tokens'
const views = ['按任务', '按运行', '按执行者'] as const
const pageSize = 10

export function PlanCostAnalysis({ costs, inspect }: { costs: CostAnalysis; inspect(id: string): void }) {
  const [view, setView] = useState<typeof views[number]>('按任务')
  const [query, setQuery] = useState('')
  const [offset, setOffset] = useState(0)
  const { tasks, runs, workers } = costs
  const needle = query.trim().toLowerCase()
  const rows = view === '按任务' ? tasks.map(t => ({
    key: t.task, node: t.node, usd: t.usd, label: t.node + ' · ' + t.title,
    detail: [t.task, units(t.tokens), t.task_only_usd !== null && '仅归到任务 ' + price(t.task_only_usd),
      t.scope === 'unavailable' && '计量服务未就绪', t.scope === 'legacy' && '缺少历史明细'].filter(Boolean).join(' · '),
  })) : view === '按运行' ? runs.map(r => ({
    key: r.run, node: r.node, usd: r.usd, label: r.node + ' · 第 ' + r.attempt + ' 次 · ' + r.worker,
    detail: [r.run, runLabel(r.state), units(r.tokens), r.source === 'legacy' ? '仅当前运行' : costSources[r.source]].join(' · '),
  })) : workers.map(w => ({
    key: w.worker, node: '', usd: w.usd, label: w.worker,
    detail: ['已计量 ' + w.measured + ' / ' + w.runs + ' 次', units(w.tokens), '追加 ' + price(w.retry_usd), '失败 ' + price(w.failed_usd)].join(' · '),
  }))
  const matches = rows.filter(r => !needle || (r.label + ' ' + r.detail).toLowerCase().includes(needle))
    .sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1))
  const start = offset >= matches.length ? 0 : offset
  if (!tasks.length) return null
  return <details className="pm-delivery-review pm-costs">
    <summary><ActivityIcon size={18} /><span>计划费用分析</span><small>已归因 {price(costs.usd)}</small><DownIcon size={16}/></summary>
    <div className="pm-costs-body">
      <div className="pm-line">
        <b>任务已计量 {costs.measured_tasks} / {tasks.length}</b>
        <span>可见运行已计量 {costs.measured_runs} / {runs.length}</span>
      </div>
      <small>仅含已派发且可见的任务。金额按已归因记录汇总，Token 仅含已上报的模型用量。缺失数据不按零计算。</small>
      {costs.task_only_usd !== null && <small>其中 {price(costs.task_only_usd)} 来自同一任务的多次运行共用会话，未分摊给执行者。</small>}
      {costs.truncated && <small>运行和执行者明细每个任务最多显示最近 32 次。任务金额包含全部可归因记录。</small>}
      {tasks.some(t => t.scope === 'legacy') && <small>部分任务仅有当前运行信息，无法还原以往执行者的费用。</small>}
      <div className="pm-dlv-filter">
        <div role="group" aria-label="费用维度">
          {views.map(name => <button key={name} type="button" aria-pressed={view === name}
            onClick={() => { setView(name); setQuery(''); setOffset(0) }}>{name}</button>)}
        </div>
        <input type="search" aria-label="筛选费用明细" value={query} placeholder="筛选当前明细" onChange={e => { setQuery(e.target.value); setOffset(0) }} />
      </div>
      {view === '按执行者' && <small>按运行时的执行者统计。追加和失败金额可能重叠，不能相加。</small>}
      {matches.slice(start, start + pageSize).map(r => <article key={r.key}>
        <div><b>{r.label}</b><small>{r.detail}</small></div>
        <strong>{price(r.usd)}</strong>
        {r.node ? <button type="button" aria-label={'核对费用依据 ' + r.label} onClick={() => inspect(r.node)}><NextIcon /></button> : null}
      </article>)}
      {!matches.length && <small>{needle ? '没有匹配的费用明细' : '暂无可见运行明细'}</small>}
      {matches.length > pageSize && <div className="pm-line">
        <button type="button" disabled={!start} onClick={() => setOffset(start - pageSize)}>上一页</button>
        <span>{start + 1}–{Math.min(start + pageSize, matches.length)} / {matches.length}</span>
        <button type="button" disabled={start + pageSize >= matches.length} onClick={() => setOffset(start + pageSize)}>下一页</button>
      </div>}
    </div>
  </details>
}
