import { useEffect, useRef, useState, type FormEvent } from 'react'
import { FlowRunsPanel } from './flow-runs-panel.tsx'
import type { ProjectResourceAutomation } from './project-resources-panel.tsx'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
interface Preview { spec: string; timezone: string; next: string[]; stopAt: string | null }
interface Flow { id: string; name: string; status: string }
export interface ScheduledAutomation { automationId: string; triggerKind: 'cron'; triggerSpec: string; flowRef: string; enabled: boolean; stopAt: string | null; notificationPolicy: string }
const button = 'lumo-button lumo-secondary lumo-small'

export function scheduleSpec(frequency: string, time: string, weekday: string, timezone: string): string {
  const [hour, minute] = time.split(':').map(Number)
  if (!Number.isInteger(hour) || hour! < 0 || hour! > 23 || !Number.isInteger(minute) || minute! < 0 || minute! > 59 || !timezone.trim() || /\s/u.test(timezone)) return ''
  return `CRON_TZ=${timezone} ${minute} ${hour} * * ${frequency === 'weekly' ? weekday : frequency === 'weekdays' ? '1-5' : '*'}`
}
function displayTime(value: string, timezone?: string): string {
  try { return new Date(value).toLocaleString('zh-CN', { ...(timezone ? { timeZone: timezone } : {}), timeZoneName: 'short' }) } catch { return value }
}

export function AutomationScheduleWizard({ projectID, request, locked, onCreate }: { projectID: string; request: Request; locked: boolean; onCreate: (body: ScheduledAutomation) => Promise<boolean> }) {
  const [automationID, setAutomationID] = useState(() => `schedule-${crypto.randomUUID()}`)
  const [flows, setFlows] = useState<Flow[]>([]), [flowID, setFlowID] = useState('')
  const [frequency, setFrequency] = useState('weekly'), [time, setTime] = useState('09:00'), [weekday, setWeekday] = useState('1')
  const [timezone, setTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  const [stopDate, setStopDate] = useState(''), [policy, setPolicy] = useState('attention')
  const [preview, setPreview] = useState<Preview | null>(null), [error, setError] = useState(''), [directoryError, setDirectoryError] = useState('')
  const [loading, setLoading] = useState(false), [revision, setRevision] = useState(0)
  const pending = useRef(false), generation = useRef(0)
  const spec = scheduleSpec(frequency, time, weekday, timezone)
  useEffect(() => {
    const controller = new AbortController(); let active = true
    setDirectoryError(''); setFlows([]); setFlowID('')
    void request<{ flows: Flow[] }>(`/lumo/api/projects/${encodeURIComponent(projectID)}/flows/management`, { signal: controller.signal }).then(value => {
      if (!active) return
      if (!Array.isArray(value.flows)) throw new Error('流程目录不可用')
      const available = value.flows.filter(flow => ['published', 'targeted'].includes(flow.status))
      setFlows(available); setFlowID(available[0]?.id ?? '')
    }).catch(reason => { if (active) setDirectoryError(reason instanceof Error ? reason.message : String(reason)) })
    return () => { active = false; controller.abort() }
  }, [projectID, request, revision])
  useEffect(() => {
    const epoch = ++generation.current, controller = new AbortController()
    setPreview(null); setError(''); setLoading(Boolean(spec))
    const timer = setTimeout(() => {
      if (!spec) { setError('请填写有效时间和时区'); return }
      void request<Preview>(`/lumo/api/projects/${encodeURIComponent(projectID)}/cron/preview`, { method: 'POST', body: JSON.stringify({ spec, stopDate }), signal: controller.signal }).then(value => {
        if (epoch !== generation.current) return
        if (value.spec !== spec || !Array.isArray(value.next) || !value.timezone) throw new Error('调度预览无效')
        setPreview(value)
      }).catch(reason => { if (epoch === generation.current) setError(reason instanceof Error ? reason.message : String(reason)) }).finally(() => { if (epoch === generation.current) setLoading(false) })
    }, 250)
    return () => { ++generation.current; clearTimeout(timer); controller.abort() }
  }, [projectID, request, spec, stopDate, revision])
  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (pending.current || locked || !flowID || !flows.some(flow => flow.id === flowID) || !preview?.next.length || preview.spec !== spec) return
    pending.current = true
    try {
      const saved = await onCreate({ automationId: automationID, triggerKind: 'cron', triggerSpec: spec, flowRef: flowID, enabled: true, stopAt: preview.stopAt, notificationPolicy: policy })
      if (saved) { setAutomationID(`schedule-${crypto.randomUUID()}`); setRevision(value => value + 1) }
    } finally { pending.current = false }
  }
  return <form className="lumo-governance-form lumo-cluster-form" onSubmit={event => void save(event)} aria-label="定期任务向导"><fieldset disabled={locked}>
    <legend>定期周报、巡检与持续跟进</legend>
    <label>要执行的业务流程<select aria-label="定期任务流程" value={flowID} onChange={event => setFlowID(event.target.value)}><option value="">选择已发布流程</option>{flows.map(flow => <option value={flow.id} key={flow.id}>{flow.name}</option>)}</select></label>
    {directoryError ? <p role="alert">{directoryError}</p> : !flows.length ? <p>先在业务模板中创建流程并完成发布，再安排定期运行。</p> : null}
    <label>频率<select aria-label="运行频率" value={frequency} onChange={event => setFrequency(event.target.value)}><option value="daily">每天</option><option value="weekdays">每个工作日（周一至周五）</option><option value="weekly">每周</option></select></label>
    {frequency === 'weekly' ? <label>星期<select aria-label="运行星期" value={weekday} onChange={event => setWeekday(event.target.value)}>{['日', '一', '二', '三', '四', '五', '六'].map((day, index) => <option key={day} value={index}>星期{day}</option>)}</select></label> : null}
    <label>当地时间<input aria-label="运行时间" type="time" required value={time} onChange={event => setTime(event.target.value)} /></label>
    <label>时区<input aria-label="运行时区" list="automation-timezones" required value={timezone} onChange={event => setTimezone(event.target.value)} /><datalist id="automation-timezones">{['Asia/Shanghai', 'Europe/Paris', 'America/New_York', 'America/Los_Angeles', 'UTC'].map(zone => <option key={zone} value={zone} />)}</datalist></label>
    <label>停止日期（含当天，可留空）<input aria-label="停止日期" type="date" value={stopDate} onChange={event => setStopDate(event.target.value)} /></label>
    <label>工作台提醒<select aria-label="自动化提醒条件" value={policy} onChange={event => setPolicy(event.target.value)}><option value="attention">仅失败、等待处理和调度异常</option><option value="all">每次运行结果</option><option value="none">静默，按需查看记录</option></select></label>
    <p>输出位置：当前项目 → 自动化 → 流程运行记录。业务文件按所选流程的输出步骤保存；资料来源、负责人和输出目标沿用已审核的流程。</p>
    {loading ? <p role="status">正在按实际调度规则计算…</p> : null}{error ? <p role="alert">{error}</p> : null}
    {preview ? <div aria-label="下次运行预览"><b>下次运行 · {preview.timezone}</b>{preview.next.length ? <ol>{preview.next.map(value => <li key={value}>{displayTime(value, preview.timezone)}</li>)}</ol> : <p>停止日期前没有下一次运行，请调整时间或停止日期。</p>}{preview.stopAt ? <p>到 {displayTime(preview.stopAt, preview.timezone)} 停止新运行，已启动的执行继续完成。</p> : null}</div> : null}
    <button className={button} type="submit" disabled={locked || loading || !flowID || !preview?.next.length}>创建定期任务</button>
    <button className={button} type="button" onClick={() => setRevision(value => value + 1)}>刷新流程和时间预览</button>
  </fieldset></form>
}

interface Status { automationId: string; flowId: string; flowName: string; flowStatus: string; nextFireAt?: string; lastError?: string; runId?: number; runStatus?: string; startedAt?: string; finishedAt?: string }
const runLabels: Record<string, string> = { running: '运行中', waiting: '等待处理', failed: '失败', succeeded: '已完成', unknown: '结果待核对' }
export function AutomationScheduleStatus({ request, projectID, automations }: { request: Request; projectID: string; automations: ProjectResourceAutomation[] }) {
  const [items, setItems] = useState<Status[]>([]), [error, setError] = useState(''), [selected, setSelected] = useState<Status | null>(null)
  const version = automations.map(rule => `${rule.automationId}:${rule.revision}`).join(',')
  useEffect(() => {
    let active = true, pending = false; const controller = new AbortController()
    setItems([]); setSelected(null); setError('')
    const read = async () => {
      if (pending) return; pending = true
      try {
        const value = await request<{ items: Status[] }>(`/lumo/api/projects/${encodeURIComponent(projectID)}/automations/status`, { signal: controller.signal })
        if (!Array.isArray(value.items)) throw new Error('调度状态暂不可用')
        if (active) { setItems(value.items); setError('') }
      } catch (reason) { if (active) setError(reason instanceof Error ? reason.message : String(reason)) } finally { pending = false }
    }
    if (version) void read()
    const timer = setInterval(() => { if (version && !document.hidden) void read() }, 30000)
    return () => { active = false; controller.abort(); clearInterval(timer) }
  }, [projectID, request, version])
  return <div aria-label="调度状态与最近结果">{error ? <p role="alert">{error}</p> : null}{items.map(item => {
    const rule = automations.find(rule => rule.automationId === item.automationId)
    if (!rule) return null
    const stopped = !!rule.stopAt && Date.parse(rule.stopAt) <= Date.now()
    const attention = !!item.lastError || ['failed', 'waiting', 'unknown'].includes(item.runStatus ?? '')
    const notify = rule.notificationPolicy !== 'none' && (rule.notificationPolicy === 'all' && !!item.runId || attention)
    const zone = rule.triggerSpec.match(/^(?:CRON_TZ|TZ)=([^ ]+)/u)?.[1]
    return <article className="lumo-cluster-panel" key={item.automationId}><b>{item.flowName || item.automationId}</b>
      <p>{!rule.enabled ? '已停用' : stopped ? '已到停止时间' : item.lastError ? `调度异常：${item.lastError}` : item.nextFireAt ? `下次运行：${displayTime(item.nextFireAt, zone)}` : !['published', 'targeted'].includes(item.flowStatus) ? '等待流程发布' : rule.triggerKind === 'cron' ? '等待调度器同步，或已无截止前的下一次运行' : '等待匹配事件'}</p>
      {item.runId ? <p role={notify ? 'status' : undefined}>{notify ? '工作台提醒 · ' : ''}最近运行 #{item.runId} · {runLabels[item.runStatus ?? ''] ?? item.runStatus}{item.finishedAt || item.startedAt ? ` · ${displayTime(item.finishedAt || item.startedAt!)}` : ''}</p> : <p>尚无运行记录</p>}
      {item.runId ? <button className={button} type="button" onClick={() => setSelected(item)}>查看运行 #{item.runId}</button> : null}
    </article>
  })}{selected?.runId ? <><button type="button" className={button} onClick={() => setSelected(null)}>收起运行记录</button><FlowRunsPanel key={`${selected.flowId}:${selected.runId}`} request={request} flows={[{ id: selected.flowId, name: selected.flowName }]} initialSelection={{ flowId: selected.flowId, runId: selected.runId }} /></> : null}</div>
}
