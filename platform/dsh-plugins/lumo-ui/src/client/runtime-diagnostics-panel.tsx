import { useEffect, useState } from 'react'
import { diagnosticServices, diagnosticsReport, type DiagnosticsReport, type ProbeState } from '../runtime-diagnostics-report.ts'
import { BusyButton, Notice, Section } from './surface-shell.tsx'
import { downloadFile } from './download-file.ts'
import './runtime-diagnostics.css'

type Props = {
  request: <T>(path: string, init?: RequestInit) => Promise<T>
  onTasks: () => void
}
const stateLabels: Record<ProbeState, string> = {
  ok: '可达', disabled: '未配置', failed: '探测失败', forbidden: '无读取权限', unknown: '未验证',
}
const mb = (bytes: number | null) => bytes === null ? '—' : Math.round(bytes / 1048576) + ' MiB'
const when = (time: string) => new Date(time).toLocaleString('zh-CN', { hour12: false })

function versionMatch(report: DiagnosticsReport) {
  const { dshVersion, targetVersion, targetSha, reportedSha } = report
  if (reportedSha && targetSha && reportedSha !== targetSha) return '提交与固定版本不一致'
  if (dshVersion && targetVersion && dshVersion !== targetVersion) return '会话包版本不一致'
  if (reportedSha && targetSha && dshVersion && targetVersion) return '提交与会话包版本匹配'
  if (dshVersion && targetVersion) return '会话包版本匹配，提交未验证'
  return '版本信息不完整'
}

function DiagnosticRows({ rows }: { rows: Array<[string, number | string | null]> }) {
  return <dl className="lumo-diagnostics-grid">{rows.map(([name, value]) => <div key={name}>
    <dt>{name}</dt><dd>{value ?? '—'}</dd>
  </div>)}</dl>
}

function Snapshot({ report, onTasks }: { report: DiagnosticsReport; onTasks: () => void }) {
  const { agents, tasks, process, services } = report
  const reachable = diagnosticServices.filter(name => services[name] === 'ok').length
  const enabled = diagnosticServices.filter(name => services[name] !== 'disabled').length
  return <>
    <Section title="服务探活" meta={enabled ? reachable + ' / ' + enabled + ' 个已配置服务可达' : '未找到已配置的服务'}>
      <dl className="lumo-diagnostics-grid">{diagnosticServices.map(name => <div key={name}>
        <dt>{name}</dt><dd data-state={services[name]}>{stateLabels[services[name]]}</dd>
      </div>)}</dl>
      <p>服务探活仅检查进程响应。项目库通过当前身份读取项目列表，对象存储只检查桶是否存在。</p>
      <DiagnosticRows rows={[
        ['项目库 · ' + (report.storage ?? '未知'), stateLabels[report.database]],
        ['对象存储', stateLabels[report.objectStore]], ['知识服务', report.knowledgeInstalled ? '已装配' : '未装配'],
      ]} />
    </Section>
    {report.mode === 'cluster' ? <Section title="Agent 与委派队列" meta="当前租户的可见范围"
      actions={<BusyButton className="lumo-small lumo-secondary" onClick={onTasks}>查看任务</BusyButton>}>
      {agents.state === 'ok' ? <DiagnosticRows rows={[
        ['已登记 Agent', agents.total], ['活跃 Agent', agents.online], ['Agent 活跃任务', agents.activeTasks],
      ]} /> : <p>Agent 目录 · {stateLabels[agents.state]}</p>}
      {tasks.state === 'ok' ? <>
        <p>最近更新的 {tasks.sampled} 条委派（最多 200 条，含人工任务）</p>
        <DiagnosticRows rows={[
          ['其中 Agent 排队中', tasks.agentsQueued], ['其中 Agent 执行中', tasks.agentsRunning],
          ['排队中', tasks.queued], ['已分配', tasks.assigned], ['执行中', tasks.running],
          ['阻塞', tasks.blocked], ['失败', tasks.failed], ['失败任务最近更新', tasks.lastFailureAt ? when(tasks.lastFailureAt) : '—'],
        ]} />
        {tasks.recentIssues.length ? <details>
          <summary>最近异常委派（{tasks.recentIssues.length}）</summary>
          <ul>{tasks.recentIssues.map((issue, index) => <li key={index}>
            {when(issue.updatedAt)} · {issue.agent ? 'Agent 委派' : '委派'} · {issue.state === 'FAILED' ? '失败' : '阻塞'}
          </li>)}</ul>
        </details> : null}
      </> : <p>委派队列 · {stateLabels[tasks.state]}</p>}
    </Section> : <p>服务器单例未启用集群委派队列。</p>}
    <Section title="版本与进程" meta={versionMatch(report)}>
      <DiagnosticRows rows={[
        ['部署状态', report.mode === 'standalone' ? '服务器单例' : report.clusterReady ? '集群已就绪' : '集群未就绪'],
        ['Lumo Harness', report.platformVersion], ['DeepSeek Harness 会话包', report.dshVersion],
        ['固定版本', report.targetVersion], ['目标提交', report.targetSha?.slice(0, 12) ?? null],
        ['上报提交', report.reportedSha?.slice(0, 12) ?? '未上报'], ['Node.js', process.node],
        ['进程运行时间', process.uptimeSeconds === null ? null : Math.floor(process.uptimeSeconds / 60) + ' 分钟'],
        ['常驻内存', mb(process.rssBytes)], ['堆内存使用 / 分配', mb(process.heapUsedBytes) + ' / ' + mb(process.heapTotalBytes)],
      ]} />
    </Section>
  </>
}

export function RuntimeDiagnosticsPanel({ request, onTasks }: Props) {
  const [reload, setReload] = useState(0)
  const [report, setReport] = useState<DiagnosticsReport | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), 10_000)
    let active = true
    setLoading(true); setReport(null); setError('')
    void request('/lumo/api/ops/diagnostics', { signal: controller.signal, cache: 'no-store' })
      .then(data => { if (active) setReport(diagnosticsReport(data)) })
      .catch(() => { if (active) setError('无法读取运行诊断。请检查平台管理员权限和连接后重试。') })
      .finally(() => { window.clearTimeout(timer); if (active) setLoading(false) })
    return () => { active = false; window.clearTimeout(timer); controller.abort() }
  }, [request, reload])

  const download = () => {
    if (!report || loading) return
    try {
      const text = JSON.stringify(diagnosticsReport(report), null, 2)
      downloadFile(new Blob([text], { type: 'application/json' }), 'lumo-diagnostics-' + report.sampledAt.slice(0, 10) + '.json')
      setError('')
    } catch { setError('诊断报告下载失败，请检查浏览器的下载设置。') }
  }
  return <div className="lumo-diagnostics" aria-busy={loading}>
    <div className="lumo-diagnostics-header">
      <div><h2>运行诊断</h2><p role="status">{loading ? '正在读取服务状态…' : report ? '采样时间 ' + when(report.sampledAt) : '本次未取得数据'}</p></div>
      <div className="lumo-diagnostics-actions">
        <BusyButton busy={loading} className="lumo-secondary" onClick={() => setReload(n => n + 1)}>重新检测</BusyButton>
        <BusyButton disabled={loading || !report} className="lumo-primary" onClick={download}>下载脱敏报告</BusyButton>
      </div>
    </div>
    <p>报告仅包含版本、时间、资源用量和状态统计。不会导出身份、地址、凭据、任务内容或错误原文。</p>
    {error ? <Notice error>{error}</Notice> : null}
    {report ? <Snapshot report={report} onTasks={onTasks} /> : null}
  </div>
}
