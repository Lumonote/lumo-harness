import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { QualityCollectInput, QualityCollection, QualityCollectionSummary } from '../../../agent-teams/src/quality-types.ts'
import type { TeamQualityCatalog, TeamQualityReport, TeamQualityRecommendation } from '../team-quality-routes.ts'
import { ApiError } from './api.ts'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
type Props = { request: Request; actor: { realm: string; userId: string }; admin: boolean; pollIntervalMs?: number }
const base = '/lumo/api/team-quality', button = 'lumo-button lumo-secondary'
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const stateLabel = { running: '运行中', completed: '已完成', failed: '失败', cancelled: '已取消' }
const percent = (value: number | null) => value === null ? '暂无样本' : `${(value * 100).toFixed(1)}%`
const money = (value: number | null) => value === null ? '尚未结算' : `$${(value / 1_000_000).toFixed(6)}`

export function TeamQualityPanel(props: Props) {
  // 身份改变即卸载旧状态，异步响应也不能带入下一位用户的视图。
  return props.admin ? <QualityPanel key={`${props.actor.realm}:${props.actor.userId}`} {...props} /> : null
}

function QualityPanel({ request, pollIntervalMs = 2000 }: Props) {
  const [catalog, setCatalog] = useState<TeamQualityCatalog | null>(null), [rows, setRows] = useState<QualityCollectionSummary[]>([])
  const [suiteId, setSuiteId] = useState(''), [configurationId, setConfigurationId] = useState(''), [repetitions, setRepetitions] = useState(1)
  const [selectedId, setSelectedId] = useState(''), [report, setReport] = useState<TeamQualityReport | null>(null)
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [loading, setLoading] = useState(true)
  const [refresh, setRefresh] = useState(0), [reportRefresh, setReportRefresh] = useState(0)
  const [pendingStart, setPendingStart] = useState<QualityCollectInput | null>(null)
  const [startRejected, setStartRejected] = useState(false)
  const [policyText, setPolicyText] = useState(''), [baselineId, setBaselineId] = useState(''), [recommendation, setRecommendation] = useState<TeamQualityRecommendation | null>(null)
  const alive = useRef(true), locked = useRef(false), reportEpoch = useRef(0), authorityEpoch = useRef(0)
  const clearDenied = (reason: unknown) => {
    if (reason instanceof ApiError && [401, 403].includes(reason.status)) {
      ++authorityEpoch.current; ++reportEpoch.current; setLoading(false); setCatalog(null); setRows([]); setSelectedId(''); setReport(null); setRecommendation(null); setPendingStart(null)
    }
  }
  useEffect(() => { alive.current = true; return () => { alive.current = false; ++reportEpoch.current } }, [])
  useEffect(() => {
    let current = true
    const authority = authorityEpoch.current
    setLoading(true)
    void Promise.all([request<TeamQualityCatalog>(base + '/catalog'), request<QualityCollectionSummary[]>(base + '/collections')]).then(([next, records]) => {
      if (!current || authority !== authorityEpoch.current) return
      setCatalog(next); setRows(records); setError('')
      setSuiteId(value => next.suites.some(suite => suite.id === value) ? value : next.suites[0]?.id ?? '')
      setConfigurationId(value => next.configurations.some(configuration => configuration.id === value) ? value : next.configurations[0]?.id ?? '')
    }).catch(reason => { if (current && authority === authorityEpoch.current) { clearDenied(reason); setError(message(reason)); setCatalog(null); setRows([]); setSelectedId(''); setReport(null) } })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [request, refresh])
  useEffect(() => {
    const generation = ++reportEpoch.current
    let timer: ReturnType<typeof setTimeout> | undefined
    if (!selectedId) return
    const read = async () => {
      try {
        const next = await request<TeamQualityReport>(`${base}/collections/${encodeURIComponent(selectedId)}`)
        if (generation !== reportEpoch.current) return
        setReport(next); setError('')
        setRows(prior => [next.collection, ...prior.filter(row => row.id !== next.collection.id)])
        if (next.collection.state === 'running') timer = setTimeout(() => void read(), pollIntervalMs)
      } catch (reason) {
        if (generation === reportEpoch.current) { clearDenied(reason); setReport(null); setRecommendation(null); setError(message(reason)) }
      }
    }
    void read()
    return () => { ++reportEpoch.current; if (timer) clearTimeout(timer) }
  }, [request, selectedId, reportRefresh, pollIntervalMs])
  const act = async (operation: () => Promise<void>) => {
    if (locked.current) return
    locked.current = true; setBusy(true); setError('')
    try { await operation() } catch (reason) { if (alive.current) { clearDenied(reason); setError(message(reason)) } }
    finally { if (alive.current) { locked.current = false; setBusy(false) } }
  }
  const start = (event: FormEvent) => {
    event.preventDefault()
    if (!catalog || !suiteId || !configurationId || !Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 20) return
    void act(async () => {
      const authority = authorityEpoch.current
      const input = pendingStart && !startRejected ? pendingStart : { id: pendingStart?.id ?? crypto.randomUUID(), suiteId, configurationId, repetitions }
      setPendingStart(input); setStartRejected(false)
      let collection: QualityCollection
      try { collection = await request<QualityCollection>(base + '/collections', { method: 'POST', body: JSON.stringify(input) }) }
      catch (reason) {
        // A 400 allows correcting the form, but is not proof that an earlier
        // request was never admitted. Keep its ID so immutable server inputs
        // prevent a second charged collection after a lost response.
        if (alive.current && authority === authorityEpoch.current && reason instanceof ApiError && reason.status === 400) setStartRejected(true)
        throw reason
      }
      if (!alive.current || authority !== authorityEpoch.current) return
      setPendingStart(null); setRows(prior => [collection, ...prior.filter(row => row.id !== collection.id)])
      setReport(null); setRecommendation(null); setSelectedId(collection.id); setReportRefresh(value => value + 1)
    })
  }
  const recoverStart = () => void act(async () => {
    if (!pendingStart) return
    const authority = authorityEpoch.current
    const next = await request<TeamQualityReport>(`${base}/collections/${encodeURIComponent(pendingStart.id)}`)
    if (!alive.current || authority !== authorityEpoch.current) return
    setPendingStart(null); setStartRejected(false); setReport(next); setSelectedId(next.collection.id)
    setRows(prior => [next.collection, ...prior.filter(row => row.id !== next.collection.id)])
    setReportRefresh(value => value + 1)
  })
  const cancel = () => void act(async () => {
    const authority = authorityEpoch.current
    ++reportEpoch.current
    const collection = await request<QualityCollection>(`${base}/collections/${encodeURIComponent(selectedId)}/cancel`, { method: 'POST', body: '{}' })
    if (!alive.current || authority !== authorityEpoch.current) return
    setRows(prior => prior.map(row => row.id === collection.id ? collection : row))
    setReport(prior => prior ? { ...prior, collection } : null)
    setReportRefresh(value => value + 1)
  })
  const recommend = (event: FormEvent) => {
    event.preventDefault()
    void act(async () => {
      const authority = authorityEpoch.current
      const policy = JSON.parse(policyText) as unknown
      const result = await request<TeamQualityRecommendation>(base + '/recommendations', { method: 'POST', body: JSON.stringify({ candidateId: selectedId, ...(baselineId ? { baselineId } : {}), policy }) })
      if (alive.current && authority === authorityEpoch.current) setRecommendation(result)
    })
  }
  const chosen = catalog?.configurations.find(configuration => configuration.id === configurationId)
  const suite = catalog?.suites.find(value => value.id === suiteId)
  const hasRunning = rows.some(row => row.state === 'running')
  return <section className="lumo-cluster-panel" aria-label="团队质量评测" aria-busy={busy || loading}>
    <div className="lumo-section-title"><h2>团队质量评测</h2><button className={button} disabled={busy || loading} onClick={() => { setRefresh(value => value + 1); setReportRefresh(value => value + 1) }}>刷新评测记录</button></div>
    <p>对固定套件执行实际模型调用，会产生费用，并使用当前用户和项目的预算。每个角色及审核员独立运行；刷新和查看报告不会启动评测。</p>
    {catalog ? <p>固定项目：{catalog.scope.projectId} · {catalog.scope.realm} · {catalog.scope.ownerUserId}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {catalog && !catalog.available ? <p role="status">评测运行环境暂不可用；已有报告仍可查看。</p> : null}
    <form onSubmit={start}>
      <fieldset disabled={busy || loading || !!pendingStart && !startRejected}><legend>执行设置</legend>
        <label>评测套件<select value={suiteId} onChange={event => setSuiteId(event.target.value)}>{catalog?.suites.map(value => <option key={value.id} value={value.id}>{value.id} · 修订 {value.revision} · {value.cases} 题</option>)}</select></label>
        <label>团队配置<select value={configurationId} onChange={event => setConfigurationId(event.target.value)}>{catalog?.configurations.map(value => <option key={value.id} value={value.id}>{value.id} · {value.configuration.topology}</option>)}</select></label>
        <label>重复次数<input type="number" min={1} max={20} step={1} value={repetitions} onChange={event => setRepetitions(Number(event.target.value))} /></label>
      </fieldset>
      {chosen ? <p>{chosen.configuration.members.map(member => `${member.role}: ${member.provider}/${member.model}（角色版本 ${member.preset_revision}）`).join('；')}</p> : null}
      {suite && chosen ? <p>预计 {suite.cases * repetitions} 次任务试验、{suite.cases * repetitions * chosen.configuration.members.length} 个独立会话。实际费用以结算记录为准。</p> : null}
      {pendingStart ? <><p>{startRejected ? '请求被拒绝，可修正设置后重试；保留原请求标识以核对已有评测。' : '启动结果尚未确认，重试会沿用原请求和参数。'} {pendingStart.id}</p><button type="button" className={button} disabled={busy || loading} onClick={recoverStart}>查看原请求记录</button></> : null}
      <button className="lumo-button lumo-primary" disabled={busy || loading || !suiteId || !configurationId || (!catalog?.available || hasRunning) && !pendingStart}>{pendingStart ? startRejected ? '修正后重试' : '重试原启动请求' : '启动真实评测'}</button>
    </form>
    <h3>评测记录</h3>
    {rows.length ? <ul>{rows.map(row => <li key={row.id}><b>{row.configuration.id}</b> · {row.suiteId} · {row.repetitions} 次 · <span>{stateLabel[row.state]}</span> · {row.startedAt}<button className={button} disabled={busy} onClick={() => { setSelectedId(row.id); setReport(null); setRecommendation(null); setPolicyText(''); setReportRefresh(value => value + 1) }}>查看 {row.id}</button></li>)}</ul> : <p>暂无评测记录。</p>}
    {report ? <>
      <h3>评测报告 · {stateLabel[report.collection.state]}</h3>
      <p>{report.collection.id} · 套件摘要 {report.collection.suiteDigest} · 执行配置摘要 {report.collection.executionDigest}</p>
      {report.collection.error ? <p role="alert">{report.collection.error}</p> : null}
      {report.collection.state === 'running' ? <button className={button} disabled={busy} onClick={cancel}>取消本次评测</button> : null}
      {report.metrics.groups.map(group => <div key={group.configuration.id} className="lumo-metric-grid">
        <p>任务样本：{group.metrics.tasks.trials}</p><p>成功率：{percent(group.metrics.tasks.success_rate_observed)}</p>
        <p>误放行占比：{percent(group.metrics.review.defective_fraction_of_approvals)}</p><p>返工率：{percent(group.metrics.rework.rate)}</p>
        <p>P95 耗时：{group.metrics.latency_ms.all_terminal_trials.p95 ?? '暂无样本'} 毫秒</p>
        <p>结算覆盖：{percent(group.metrics.cost.coverage)}</p><p>总费用：{money(group.metrics.cost.total_microusd)}</p><p>每次成功费用：{money(group.metrics.cost.microusd_per_success)}</p>
      </div>)}
      <h4>会话与计量证据</h4>
      {report.collection.sessions.length ? report.collection.sessions.map(session => <details key={session.sessionRef}><summary><span>{session.sessionRef}</span> · {session.role} · {session.provider}/{session.model} · {session.meter.complete ? money(session.meter.microusd) : '尚未结算'}</summary><p>Trace：{session.traceId}</p><p>计量引用：{session.meter.refs.map(ref => <code key={ref}>{ref}</code>)}</p><pre>{session.output}</pre><details><summary>原始会话事件</summary><pre>{JSON.stringify(session.events, null, 2)}</pre></details></details>) : <p>尚无会话回执。</p>}
      <details><summary>完整报告 JSON</summary><pre>{JSON.stringify(report, null, 2)}</pre></details>
      <form onSubmit={recommend}><fieldset disabled={busy || report.collection.state === 'running'}><legend>质量建议</legend>
        <p>政策需绑定套件摘要、配置 ID 与配置摘要。建议只供人工决策，不会自动切换路由。</p>
        <details><summary>本报告的政策绑定字段</summary><pre>{JSON.stringify(report.policyBinding, null, 2)}</pre></details>
        <label>基线记录（可选）<select value={baselineId} onChange={event => setBaselineId(event.target.value)}><option value="">不使用基线</option>{rows.filter(row => row.id !== selectedId && row.state === 'completed').map(row => <option key={row.id} value={row.id}>{row.id}</option>)}</select></label>
        <label>质量政策 JSON<textarea required rows={10} value={policyText} onChange={event => { setPolicyText(event.target.value); setRecommendation(null) }} /></label>
        <button className={button}>检查质量建议</button>
      </fieldset></form>
      {recommendation ? <div role="status"><p>{recommendation.eligible ? '达到建议条件，仅供人工决策。' : '未达到建议条件；请检查质量指标和结算证据。'}</p><p>{recommendation.evidenceStatus}</p><pre>{JSON.stringify(recommendation.gate, null, 2)}</pre></div> : null}
    </> : null}
  </section>
}
