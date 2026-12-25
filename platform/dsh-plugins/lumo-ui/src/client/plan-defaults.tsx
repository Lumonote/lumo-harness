import { useEffect, useState } from 'react'
import { executionID, type RemoteRequest } from './chat-remote-api.ts'
import { planURL, type Actor, type PlanSpec } from './project-plan.ts'
import { RefreshIcon } from './chat-icons.tsx'

interface Defaults { revision: number; worker: string; reviewer: string; reminder_hours: number }
interface Scope { request: RemoteRequest; project: string; actor: Actor }

async function loadDefaults({ request, project, actor }: Scope, signal?: AbortSignal, update?: Defaults) {
  const response = await request<{ project: string; user: string; realm: string; defaults: Defaults }>(
    planURL(project) + (update ? '' : '?defaults=1'), update ? {
      method: 'POST', body: JSON.stringify({ action: 'defaults', expected_user: actor.userId, expected_realm: actor.realm, defaults: update }),
    } : { cache: 'no-store', ...(signal ? { signal } : {}) })
  if (response.project !== project || response.realm !== actor.realm || response.user !== actor.userId) throw Error('项目或账号已变更')
  const d = response.defaults
  if (!d || !Number.isSafeInteger(d.revision) || d.revision < 0 || (update && d.revision !== update.revision + 1)
    || (d.worker !== '' && !executionID(d.worker)) || (d.reviewer !== '' && !executionID(d.reviewer))
    || !Number.isInteger(d.reminder_hours) || d.reminder_hours < 1 || d.reminder_hours > 720) throw Error('项目默认值响应无效')
  return d
}

export function withDefaults(spec: PlanSpec, defaults: Defaults): PlanSpec {
  const worker = defaults.worker ? `user:${defaults.worker}` : ''
  return { ...spec, reviewer: defaults.reviewer, reminder_hours: defaults.reminder_hours,
    nodes: spec.nodes.map(n => ({ ...n, worker: n.worker || worker })) }
}

export function usePlanDefaults({ request, project, actor: { realm, userId } }: Scope, enabled: boolean) {
  const [data, setData] = useState<Defaults>(), [error, setError] = useState(''), [epoch, setEpoch] = useState(0)
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    setData(undefined); setError('')
    void loadDefaults({ request, project, actor: { realm, userId } }, controller.signal).then(d => {
      if (!controller.signal.aborted) setData(d)
    }).catch(e => { if (!controller.signal.aborted) setError(String(e)) })
    return () => controller.abort()
  }, [request, project, realm, userId, epoch, enabled])
  return { data, setData, error, reload: () => setEpoch(v => v + 1) }
}

export function PlanDefaultsPanel(props: Scope & { members: Array<{ userId: string }>; editable: boolean }) {
  const [expanded, setExpanded] = useState(false)
  return <details className="pm-portfolio" onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary>新计划默认值</summary>
    {expanded ? <DefaultsEditor {...props}/> : null}
  </details>
}

function DefaultsEditor(props: Scope & { members: Array<{ userId: string }>; editable: boolean }) {
  const { data, setData, error, reload } = usePlanDefaults(props, true)
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState(''), [failed, setFailed] = useState('')
  const save = async () => {
    if (!data || busy || !props.editable) return
    setBusy(true); setNotice(''); setFailed('')
    try {
      setData(await loadDefaults(props, undefined, data))
      setNotice('已保存，仅对新计划生效')
    } catch (e) { setFailed(String(e)) } finally { setBusy(false) }
  }
  const update = (patch: Partial<Defaults>) => {
    if (data) setData({ ...data, ...patch })
    setNotice(''); setFailed('')
  }
  const conflict = data?.worker && data.worker === data.reviewer
  return <section className="pm-work" aria-label="计划默认值">
    {error || failed ? <p role="alert">{error || failed}</p> : null}
    {notice ? <small role="status">{notice}</small> : null}
    {data ? <fieldset className="pm-editor" disabled={!props.editable || busy}>
      <div className="pm-fields">
        {(['worker', 'reviewer'] as const).map(field => <label key={field}>{field === 'worker' ? '默认任务负责人' : '默认评审联系人'}
          <select value={data[field]} onChange={e => update({ [field]: e.target.value })}>
            <option value="">{field === 'worker' ? '按能力与负载自动分派' : '未指定'}</option>
            {props.members.map(m => <option key={m.userId} value={m.userId}>{m.userId}</option>)}
          </select>
        </label>)}
        <label>默认催办间隔（小时）<input type="number" min={1} max={720} value={data.reminder_hours} onChange={e => update({ reminder_hours: Number(e.target.value) })}/></label>
      </div>
    </fieldset> : !error ? <small>正在读取默认值…</small> : null}
    {conflict ? <small role="alert">负责人和评审联系人不能相同</small> : null}
    <div className="pm-actions">
      {props.editable && data ? <button type="button" className="pm-primary" onClick={() => void save()}
        disabled={busy || !!conflict || !Number.isInteger(data.reminder_hours) || data.reminder_hours < 1 || data.reminder_hours > 720}>保存默认值</button> : null}
      <button type="button" className="pm-icon" disabled={busy} title="重新读取默认值" aria-label="重新读取默认值" onClick={() => { setNotice(''); setFailed(''); reload() }}><RefreshIcon/></button>
    </div>
  </section>
}
