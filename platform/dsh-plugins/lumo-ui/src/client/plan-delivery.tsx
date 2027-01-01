import { useEffect, useRef, useState } from 'react'
import type { RemoteRequest } from './chat-remote-api.ts'
import { ActivityIcon, DownloadIcon, DownIcon, FileTypeIcon, MembersIcon, NextIcon, RefreshIcon } from './chat-icons.tsx'
import { deliveryExport, deliveryReport, fileLabel, readDelivery, retrospectiveDraft, type DeliveryItem, type DeliveryReport } from './delivery-report.ts'
import { checkLabels, verificationLabels, type CandidateVerification } from './delivery-checks.ts'
import { money, type Actor, type Plan, type PlanRow } from './project-plan.ts'
import { onRuntimeStatus, runtimeStatus } from './runtime-status.ts'
import { PlanCostAnalysis } from './plan-cost-analysis.tsx'
import './plan-delivery.css'

interface Props {
  plan: Plan
  actor: Actor
  rows: PlanRow[]
  request: RemoteRequest
  inspect(id: string): void
  analyze?: ((draft: string) => void) | undefined
}

const publication = { pending: '等待发起草稿', publishing: '正在发起草稿', draft: '已有草稿 PR 发布记录' }
const source = { repository: '仓库', artifact: '附件', file: '受控文件' }

function DeliveryStatus({ report }: { report: DeliveryReport }) {
  const accepted = report.tasks.filter(t => t.row.done).length
  const total = report.tasks.length
  const percent = total ? Math.round(accepted * 100 / total) : 0
  return <div className="pm-dlv-status">
    <svg viewBox="0 0 44 44" aria-hidden="true" fill="none" strokeWidth="4">
      <circle cx="22" cy="22" r="18" stroke="var(--lumo-line)" />
      <circle cx="22" cy="22" r="18" transform="rotate(-90 22 22)" pathLength="100" stroke="currentColor"
        strokeDasharray={`${percent} 100`} strokeLinecap={accepted ? 'round' : 'butt'}/>
    </svg>
    <div><strong>交付核对</strong>
      <small>已验收 {accepted} / {total} · 内部证据齐全 {report.tasks.filter(t => !t.missing.length).length} 项</small></div>
  </div>
}

type CandidateProps = {
  proof: CandidateVerification
  tasks: DeliveryReport['tasks']
  inspect: Props['inspect']
  refresh(): void
}

function CrossChecks({ proof, tasks, inspect }: Pick<CandidateProps, 'proof' | 'tasks' | 'inspect'>) {
  const cross = proof.cross_repository
  if (!cross) return null
  return <section className="pm-dlv-combination" aria-label="跨仓联测记录">
    <div className="pm-line">
      <b>跨仓联测{cross.required ? ' · 必需' : ''}</b>
      <span className="pm-dlv-tag" data-complete={cross.state === 'passed'} data-risk={['stale', 'failed'].includes(cross.state)}>
        {verificationLabels[cross.state]}
      </span>
    </div>
    {cross.state === 'forbidden' ? <small>当前账号无权核对完整组合，成员和联测详情已隐藏。</small> : <>
      {cross.state === 'stale' && <small>成员版本或联测记录已变化，请重新核验当前组合。</small>}
      {cross.state === 'unverified' && <small>请核对成员、策略和对应联合检查。组合摘要需在支持 Web Crypto 的安全连接下核对。</small>}
      {cross.state === 'failed' && <small>请先检查各仓运行结果，再查看对应版本的联合检查。</small>}
      {cross.policy_revision && <small>组合策略 · {cross.policy_revision}</small>}
      {cross.digest && <small>组合 SHA-256 · <code>{cross.digest}</code></small>}
      {cross.job && <small>应核对的联合检查 · <code>{cross.job}</code></small>}
      {cross.job_id && <small>联合检查 ID · <code>{cross.job_id}</code></small>}
      {cross.members?.map(member => {
        const candidate = tasks.find(t => t.item?.task === member.task)
        if (!candidate) return null
        return <div className="pm-dlv-member" key={member.task}>
          <div className="pm-line">
            <b>{member.repository}</b>
            <button type="button" onClick={() => inspect(candidate.row.n.id)}>核对任务 {candidate.row.n.id}<NextIcon /></button>
          </div>
          <small>{member.scope === 'github_merge_group' ? '合并队列' : '分支提交'} · {verificationLabels[member.state]} · 第 {member.attempt} 次运行 {member.run}</small>
          <small>被测提交 · <code>{member.tested_sha}</code></small>
          {candidate.verification.url && <a href={candidate.verification.url} target="_blank" rel="noopener noreferrer">
            CI 运行 {member.ci_run_id} · 第 {member.ci_attempt} 次
          </a>}
        </div>
      })}
      <small>联测仅覆盖策略指定的仓库与本次候选版本。各仓发布和合并仍需独立确认。</small>
    </>}
  </section>
}

function CandidateChecks({ proof, item, tasks, inspect, refresh }: CandidateProps & { item: DeliveryItem }) {
  if (proof.state === 'not_applicable') return null
  return <section className="pm-dlv-checks" aria-label="代码验证记录">
    <div className="pm-line">
      <b>外部检查{proof.required ? ' · 必需' : ''}</b>
      <button type="button" onClick={refresh}><RefreshIcon />重新核验候选</button>
      {proof.url ? <a href={proof.url} target="_blank" rel="noopener noreferrer">查看 CI 记录</a> : null}
    </div>
    {proof.state === 'forbidden' ? <small>当前账号无权查看检查详情。</small> : <>
      {proof.scope === 'github_push_head' && <small>{proof.cross_repository
        ? '本仓仅核验分支推送的提交，未覆盖合并队列。跨仓联测另列。'
        : '仅核验单仓分支推送的提交，未覆盖合并队列或跨仓组合候选。'}</small>}
      {proof.scope === 'github_merge_group' && <small>合并队列候选 · {verificationLabels[proof.state]}。以队列生成的候选提交核对被测版本。</small>}
      {proof.state === 'unverified' ? <small>缺少可核验的当前版本检查结果，请核对仓库与提交。</small> : null}
      {proof.repository ? <small>仓库 · {proof.repository}{proof.repository_id && ' · ID ' + proof.repository_id}</small> : null}
      {proof.current_head_sha ? <small>当前 PR 提交 · <code>{proof.current_head_sha}</code></small> : null}
      {proof.merge_group_sha && <small>队列候选 · <code>{proof.merge_group_sha}</code></small>}
      {proof.merge_group_ref && <small>队列引用 · <code>{proof.merge_group_ref}</code></small>}
      {proof.queue_entry_id && <small>队列条目 · <code>{proof.queue_entry_id}</code></small>}
      {proof.tested_sha ? <small>被测提交 · <code>{proof.tested_sha}</code></small> : null}
      {proof.ci_run_id ? <small>CI 运行 {proof.ci_run_id} · 第 {proof.ci_attempt} 次</small> : null}
      {proof.checked_at ? <small>核验于 {new Date(proof.checked_at).toLocaleString()}{proof.policy_revision && ' · 策略 ' + proof.policy_revision}</small> : null}
      {proof.evidence_ref && <small>审计凭据 · <code>{proof.evidence_ref}</code></small>}
      {proof.checks?.length ? <ul aria-label={proof.state === 'stale' ? '历史检查明细' : '检查明细'}>
        {proof.checks.map(c => <li key={c.name}><span>{c.name}</span>
          <span className="pm-dlv-tag" data-complete={proof.state === 'passed' && c.state === 'passed'} data-risk={c.state === 'failed'}>
            {proof.state === 'stale' && '历史 · '}{checkLabels[c.state]}
          </span>
        </li>)}
      </ul> : null}
      <CrossChecks proof={proof} tasks={tasks} inspect={inspect} />
    </>}
    <small>仓库发布 · {item.publication ? publication[item.publication] : '无可见发布记录'}。当前 PR 和合并状态以仓库为准。</small>
  </section>
}

function DeliverySummary({ report, inspect }: { report: DeliveryReport; inspect: Props['inspect'] }) {
  return <>
    {report.limited ? <small>部分任务受限，统计和导出均已排除。</small> : null}
    {report.truncated ? <p role="note">每项任务最多列出 32 个附件，冲突检查和导出范围相同。请打开任务核对全部附件。</p> : null}
    {report.clashes.length ? <section className="pm-review pm-dlv-warning">
      <strong>同名文件需核对 · {report.clashes.length}</strong>
      <small>不同任务的文件摘要不一致。仓库文件按仓库和路径比对。</small>
      {report.clashes.map((c, i) => <div className="pm-line" key={i}><span>{c.name} · {c.versions} 个版本</span>
        <div className="pm-actions">{c.nodes.map(n => <button type="button" key={n} onClick={() => inspect(n)}>查看 {n}</button>)}</div>
      </div>)}
    </section> : null}
    <PlanCostAnalysis costs={report.costs} inspect={inspect} />
    <details className="pm-delivery-review">
      <summary><ActivityIcon size={18}/><span>里程碑费用与复盘</span><small>{report.milestones.length} 组</small><DownIcon size={16}/></summary>
      <div className="pm-dlv-columns">
        <section className="pm-dlv-milestones">
          {report.milestones.length ? report.milestones.map((m, i) => <article key={i}>
            <div className="pm-line"><b>{m.name}</b><strong>{money(m.cost)}</strong></div>
            <progress aria-label={m.name + ' 验收进度'} value={m.accepted} max={m.total} />
            <dl>{[['已验收', `${m.accepted} / ${m.total}`], ['逾期', m.overdue], ['追加运行', m.retries], ['已计量', `${m.measured} / ${m.total}`]].map(([key, value]) =>
              <div key={key}><dt>{key}</dt><dd data-alert={key === '逾期' && m.overdue > 0}>{value}</dd></div>)}</dl>
          </article>) : <small>暂无可见里程碑</small>}
          <small>按 UTC 验收日统计逾期，费用仅含可归因的任务。</small>
        </section>
        <section className="pm-dlv-workers">
          <div className="pm-line"><b><MembersIcon size={16}/>执行者复盘</b><small>已验收 / 总数</small></div>
          {report.workers.length ? report.workers.map(w => <article key={w.id}>
            <div><b>{w.id}</b><small>{w.recommendation}</small></div>
            <span data-complete={w.accepted === w.total}>{w.accepted} / {w.total}</span>
          </article>) : <small>暂无执行记录</small>}
          <small>按当前执行者汇总，改派前的尝试仅计入里程碑。</small>
        </section>
      </div>
    </details>
  </>
}

function DeliveryList({ report, inspect, refreshing, refresh }: { report: DeliveryReport; inspect: Props['inspect']; refreshing: boolean; refresh(): void }) {
  const [filter, setFilter] = useState('全部任务')
  const [query, setQuery] = useState('')
  const match = (...values: string[]) => values.some(v => v.toLowerCase().includes(query.trim().toLowerCase()))
  const files = report.files.filter(({ row, file }) => match(row.n.title, row.n.id, fileLabel(file), file.sha256))
  const tasks = report.tasks.filter(({ row, missing, item, warnings, verification }) => (filter !== '待补证' || missing.length)
    && (filter !== '需复核' || warnings.length)
    && (match(row.n.title, row.n.id, item?.manifest ?? '', verification.tested_sha ?? '', verification.current_head_sha ?? '',
      verification.ci_run_id ?? '', verificationLabels[verification.state], verification.evidence_ref ?? '', verification.queue_entry_id ?? '',
      verification.merge_group_sha ?? '', verification.merge_group_ref ?? '', verification.cross_repository?.digest ?? '',
      verification.cross_repository?.job ?? '', verification.cross_repository?.job_id ?? '', verification.scope === 'github_merge_group' ? '合并队列' : '',
      verification.cross_repository ? '跨仓联测 · ' + verificationLabels[verification.cross_repository.state] : '')
      || item?.files.some(f => match(fileLabel(f), f.sha256))))
  return <section className="pm-dlv-list" aria-label="交付明细">
    <div className="pm-dlv-filter">
      <div role="group" aria-label="清单视图">
        {['全部任务', '待补证', '需复核', '成果文件'].map(v => <button key={v} type="button" aria-pressed={filter === v} onClick={() => setFilter(v)}>{v}</button>)}
      </div>
      <input type="search" aria-label="查找交付" placeholder="查找任务、文件、提交或 CI 运行" value={query} onChange={e => setQuery(e.target.value)} />
    </div>
    {filter === '需复核' && <small className="pm-dlv-empty">按可见证据标记完整性、退回和版本问题。文件内容仍需人工验收。</small>}
    {filter === '成果文件' ? files.length ? files.map(({ row, file }, i) =>
      <button className="pm-dlv-file" key={i} type="button" onClick={() => inspect(row.n.id)}>
        <FileTypeIcon path={file.name} size={24}/>
        <span><b>{fileLabel(file)}</b><small>{source[file.source]} · {row.n.id} · {row.n.title}</small></span>
        <span className="pm-dlv-tag" data-complete={row.done}>{row.done ? '已验收' : '未验收'}</span>
        <code title={file.sha256}>{file.sha256.slice(0, 12)}</code><NextIcon />
      </button>) : <small className="pm-dlv-empty">没有匹配的可见文件</small>
      : tasks.length ? <>
        <div className="pm-dlv-labels" aria-hidden="true"><span>任务</span><span>执行者</span><span>验收状态</span><span>内部证据完整度</span></div>
        {tasks.map(({ row, item, retries, late, closed, coverage, missing, warnings, nextSteps, verification, checklist }) =>
          <details className="pm-delivery-item" key={row.n.id}>
            <summary>
              <span className="pm-dlv-name"><span>{row.n.id}</span><b>{row.n.title}</b></span>
              <span className="pm-dlv-assignee">{item?.worker || '待分派'}</span>
              <span className="pm-dlv-tag" data-complete={row.done} data-risk={!row.done && (row.blocked || row.overdue)}>{row.state}</span>
              <span className="pm-dlv-proof">
                <span className="pm-dlv-coverage" data-complete={coverage === 100}>
                  <progress value={coverage} max={100} aria-label="内部证据完整度" />
                  <span>{coverage}%</span>
                </span>
                {refreshing ? <small>代码验证 · 核对中</small> :
                  <small data-state={verification.state}>代码验证 · {verificationLabels[verification.state]}{verification.scope === 'github_merge_group'
                    ? '（合并队列）' : verification.state === 'passed' ? '（单仓分支）' : ''}</small>}
                {!refreshing && verification.cross_repository && <small data-state={verification.cross_repository.state}>
                  跨仓联测 · {verificationLabels[verification.cross_repository.state]}
                </small>}
              </span>
              <DownIcon size={16}/>
            </summary>
            <div className="pm-dlv-expanded">
              <div className="pm-line">
                <b>验收条款</b>
                <small>{[row.n.due && '承诺 ' + row.n.due, closed && '验收 ' + closed + (late ? '（逾期）' : ''), retries && '追加运行 ' + retries + ' 次', money(row.b.cost)].filter(Boolean).join(' · ')}</small>
              </div>
              {row.b.cost !== undefined && <>
                <small>当前运行 {money(row.b.run_cost)} · 追加运行合计 {money(row.b.retry_cost)} · 失败运行合计 {money(row.b.failed_cost)}</small>
                <small>上述金额可能重叠。共用会话缺少明确运行标记时，仅计入可确认的任务总额。</small>
              </>}
              <ol>{row.n.criteria.map((c, i) => <li key={i}>{c}</li>)}</ol>
              <ul className="pm-dlv-internal" aria-label="内部证据">
                {checklist.map(([name, ok]) => <li key={name} className="pm-dlv-tag" data-complete={ok}>{name} · {ok ? '齐全' : '待核对'}</li>)}
              </ul>
              {missing.length ? <p>待核对 · {missing.join('、')}</p> : null}
              {warnings.map(w => <p key={w}>需复核 · {w}</p>)}
              {nextSteps.length > 0 && <details><summary>如何补齐证据</summary><ul>{nextSteps.map(step => <li key={step}>{step}</li>)}</ul></details>}
              {item ? <>
                <small>任务 {item.task} · 第 {item.attempt} 次运行 {item.run}</small>
                {item.manifest ? <small>清单 SHA-256 · <code>{item.manifest}</code> · {item.entries} 个文本块</small> : null}
                {item.gate ? <small>独立审核 {item.reviewer || item.review_run} · 组合验证{item.gate === 'pass' ? '通过' : '整批退回'} · 操作人 {item.actor}</small> : null}
                {!refreshing && <CandidateChecks proof={verification} item={item} tasks={report.tasks} inspect={inspect} refresh={refresh} />}
                {item.files.map((file, i) => <small key={i}>{fileLabel(file)}{file.base && ' · 基线 ' + file.base} · SHA-256 <code>{file.sha256}</code></small>)}
              </> : null}
              <button type="button" onClick={() => inspect(row.n.id)}>{row.b.task ? '核对运行与证据' : '查看任务'}<NextIcon /></button>
            </div>
          </details>)}
        <small className="pm-dlv-note">内部证据完整度只统计完成回执、交付清单、独立审核、组合验证和业务验收。代码验证与仓库发布单独核对。</small>
      </> : <small className="pm-dlv-empty">没有匹配的可见任务</small>}
  </section>
}

function download(name: string, json: string) {
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function PlanDelivery(props: Props) {
  const { actor, plan } = props
  // Remount synchronously on loss of scope, including an attempt change within
  // the same plan revision. Never persist this projection on the device.
  const key = JSON.stringify([actor.realm, actor.userId, plan.project, plan.id, plan.revision,
    Object.entries(plan.bindings).map(([id, b]) => [id, b.task, b.run, b.attempt, b.worker, b.state, b.business, b.restricted])])
  return <ScopedDelivery key={key} {...props} />
}

function ScopedDelivery({ actor, plan, rows, request, inspect, analyze }: Props) {
  const [items, setItems] = useState<DeliveryItem[]>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const [paused, setPaused] = useState(false)
  const controller = useRef<AbortController | undefined>(undefined)
  const load = async (action?: 'export' | 'draft') => {
    const active = new AbortController()
    controller.current?.abort()
    controller.current = active
    setError('')
    setBusy(true)
    try {
      const fresh = await readDelivery(request, plan, actor, active.signal)
      if (active.signal.aborted) return
      setItems(fresh)
      if (action) {
        const report = deliveryReport(rows, fresh)
        if (action === 'export') download(`${plan.id}-v${plan.revision}-交付清单.json`, deliveryExport(plan, report))
        else analyze?.(retrospectiveDraft(plan, report))
      }
    } catch {
      if (!active.signal.aborted) {
        setItems(undefined)
        setError('无法核对当前交付版本或权限，请刷新计划后重试。')
      }
    } finally {
      if (!active.signal.aborted) {
        controller.current = undefined
        setBusy(false)
      }
    }
  }
  useEffect(() => {
    setItems(undefined)
    const pause = () => {
      controller.current?.abort()
      controller.current = undefined
      setPaused(true)
      setItems(undefined)
      setBusy(false)
      setError('当前交付记录已隐藏，请恢复连接后重新核对。')
    }
    let online = navigator.onLine !== false
    let runtime = runtimeStatus()
    const update = () => {
      if (!online || document.hidden || runtime === 'offline' || runtime === 'exited') pause()
      else if (!controller.current) { setPaused(false); void load() }
    }
    const disconnect = () => { online = false; pause() }
    const reconnect = () => { online = true; update() }
    update()
    const unsubscribe = onRuntimeStatus(status => { runtime = status; update() })
    const timer = window.setInterval(update, 30000)
    document.addEventListener('visibilitychange', update)
    window.addEventListener('offline', disconnect)
    window.addEventListener('online', reconnect)
    return () => {
      unsubscribe()
      controller.current?.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener('offline', disconnect)
      window.removeEventListener('online', reconnect)
    }
  }, [request])
  const report = items && deliveryReport(rows, busy ? items.map(({ verification: _proof, ...item }) => item) : items)
  return <section className="pm-delivery" aria-label="计划交付清单" aria-busy={busy}>
    <div className="pm-line pm-dlv-header">
      {report ? <DeliveryStatus report={report} /> : null}
      <div className="pm-actions">
      <button type="button" disabled={busy || paused} onClick={() => void load()}><RefreshIcon />核对交付</button>
      <button type="button" disabled={busy || !report?.tasks.length} onClick={() => void load('export')}><DownloadIcon />导出清单</button>
      {analyze ? <button type="button" disabled={busy || !report?.tasks.length} onClick={() => void load('draft')}>起草复盘与知识候选</button> : null}
      </div>
    </div>
    {error ? <p role="alert">{error}</p> : null}
    {report ? <><DeliverySummary report={report} inspect={inspect} /><DeliveryList report={report} inspect={inspect} refreshing={busy} refresh={() => void load()} /></>
      : busy ? <small role="status">核对交付版本与验收记录…</small> : null}
  </section>
}
