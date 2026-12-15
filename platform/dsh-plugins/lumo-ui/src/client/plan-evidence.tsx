import { useEffect, useState } from 'react'
import { readExecution, runPath, taskPath, type ExecutionSnapshot, type RemoteRequest } from './chat-remote-api.ts'
import { ApiError } from './api.ts'
import { deliveryLabel, runLabel } from './project-plan.ts'

interface Audit { event: string; actor: string; created_at: string }
interface Props { request: RemoteRequest; project: string; task: string; realm: string; initialRun?: string; open?: ((id: string) => void) | undefined; refresh?: (() => void) | undefined }

interface Receipt {
  contract: { realm: string; task_id: string; run_id: string; reviewer_user_id: string; responsible_user_id: string }
  contract_digest: string; manifest_digest?: string; resolution_digest?: string
  manifest?: { contract_digest: string; artifacts: Array<{ name: string; sha256: string }> }
  review?: { reviewer_user_id: string; contract_digest: string; manifest_digest: string; resolution_digest?: string; verdict: 'approve' | 'reject' }
}
const hash = (v?: string) => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v)
export function receiptSummary(value: Receipt, realm: string, task: string, run: string) {
  const { contract, review, manifest } = value
  if (contract?.realm !== realm || contract.task_id !== task || contract.run_id !== run || !hash(value.contract_digest)) return '交付契约与当前运行不符'
  if (!manifest) return '等待封存交付清单'
  if (!hash(value.manifest_digest) || manifest.contract_digest !== value.contract_digest || !Array.isArray(manifest.artifacts)
    || !manifest.artifacts.every(a => hash(a.sha256))) return '交付清单与当前契约不符'
  if (!review) return `待独立审核 · ${contract.reviewer_user_id}`
  if (!review.reviewer_user_id || review.reviewer_user_id === contract.responsible_user_id || review.reviewer_user_id !== contract.reviewer_user_id
    || review.contract_digest !== value.contract_digest || review.manifest_digest !== value.manifest_digest
    || (review.resolution_digest ?? '') !== (value.resolution_digest ?? '') || !['approve', 'reject'].includes(review.verdict)) return '审核记录与交付版本不符'
  return `${review.verdict === 'approve' ? '独立审核通过' : '独立审核驳回'} · ${review.reviewer_user_id} · 清单 ${value.manifest_digest}`
}

function DeliveryReceipt({ request, realm, task, run }: Pick<Props, 'request' | 'realm' | 'task'> & { run: string }) {
  const [message, setMessage] = useState('正在核对交付版本…')
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void request<Receipt>(`${runPath(task, run)}/trusted-delivery`, { signal, cache: 'no-store' }).then(value => {
      if (!signal.aborted) setMessage(receiptSummary(value, realm, task, run))
    }).catch(error => {
      if (!signal.aborted) setMessage(error instanceof ApiError && error.status === 404 ? '此运行没有可信交付契约' : '无法核对独立审核记录')
    })
    return () => controller.abort()
  }, [request, realm, task, run])
  return <small>{message}</small>
}

export function PlanEvidence({ request, project, task, realm, initialRun = '', open, refresh }: Props) {
  const [attempt, setAttempt] = useState(initialRun), [epoch, setEpoch] = useState(0), [error, setError] = useState('')
  const [result, setResult] = useState<{ snapshot: ExecutionSnapshot; events: Audit[] | null }>(), [confirm, setConfirm] = useState(''), [busy, setBusy] = useState(false)
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller
    setResult(undefined); setError(''); setConfirm('')
    void Promise.all([readExecution(request, task, attempt, signal), request<{ events: Audit[] }>(`/lumo/api/tasks/${encodeURIComponent(task)}/audit`, { signal }).catch(() => null)]).then(([snapshot, audit]) => {
      if (signal.aborted) return
      if (snapshot.task.project_id !== project || (attempt && snapshot.run?.id !== attempt)) throw new Error('运行记录与当前项目或版本不符')
      const events = Array.isArray(audit?.events) && audit.events.every(e => typeof e.event === 'string' && typeof e.actor === 'string' && typeof e.created_at === 'string') ? audit.events : null
      setResult({ snapshot, events })
    }).catch(reason => { if (!signal.aborted) setError(String(reason)) })
    return () => controller.abort()
  }, [task, request, project, attempt, epoch])
  const recover = async (action: string) => {
    if (confirm !== action) { setConfirm(action); return }
    setBusy(true); setError('')
    try {
      await request(`${taskPath(task)}/${action}`, { method: 'POST', body: JSON.stringify({ reason: '项目工作台恢复失败支路' }) })
      setAttempt(''); setEpoch(x => x + 1); refresh?.()
    } catch (reason) { setError(String(reason)) } finally { setBusy(false); setConfirm('') }
  }
  const snapshot = result?.snapshot, run = snapshot?.run
  return <div className="pm-evidence" aria-label="执行轨迹与证据">
    {error ? <p role="alert">{error}</p> : null}
    {!snapshot && !error ? <small>正在核对交付证据…</small> : null}
    {snapshot ? <>
      <div className="pm-actions"><b>{snapshot.task.title}</b><small>{run && run.id !== snapshot.runs[0]?.id ? '历史运行 · 不作为当前验收依据' : snapshot.task.business_state ? deliveryLabel(snapshot.task.business_state) : '尚无验收记录'}</small>
        {open ? <button type="button" onClick={() => open(task)}>协作与评审</button> : null}</div>
      {snapshot.runs.map((r, index) => <button type="button" key={r.id} aria-pressed={r.id === run?.id} onClick={() => setAttempt(index ? r.id : '')}>第 {r.attempt} 次 · {r.assigned_node_id || '待分配节点'} · {runLabel(r.state)}{index ? '' : ' · 当前'}</button>)}
      {run ? <small>{run.id} · {run.worker_id} {run.last_error}</small> : null}
      {run ? <DeliveryReceipt key={run.id} request={request} realm={realm} task={task} run={run.id} /> : null}
      {snapshot.resultError || snapshot.artifactError ? <p role="alert">{[snapshot.resultError, snapshot.artifactError].filter(Boolean).join(' · ')}</p> : null}
      <p>{snapshot.result?.summary || '尚无执行回执'}</p>
      {snapshot.artifacts.map(a => <small key={a.id}>{a.name} · {a.sha256 || a.id}</small>)}
      {result?.events ? <details><summary>任务审计 · {result.events.length}</summary>{result.events.map((event, i) => <small key={i}>{new Date(event.created_at).toLocaleString()} · {event.actor} · {event.event}</small>)}</details> : <small>审计记录不可用</small>}
      {run && run.id === snapshot.runs[0]?.id && ['FAILED', 'CANCELLED', 'BLOCKED'].includes(snapshot.task.state) && !['DONE', 'ARCHIVED', 'REJECTED'].includes(snapshot.task.business_state ?? '') ? <div className="pm-actions">{['retry', 'reassign'].map(action => <button type="button" key={action} disabled={busy} onClick={() => void recover(action)}>{confirm === action ? '确认' : ''}{action === 'retry' ? '重试当前任务' : '改派其他执行者'}</button>)}</div> : null}
    </> : null}
    <button type="button" disabled={busy} onClick={() => setEpoch(v => v + 1)}>刷新证据</button>
  </div>
}
