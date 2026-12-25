import { useEffect, useState } from 'react'
import { readExecution, runPath, type ExecutionSnapshot, type RemoteRequest } from './chat-remote-api.ts'
import { FileTypeIcon, RefreshIcon, ShieldIcon } from './chat-icons.tsx'
import { api, ApiError } from './api.ts'
import { deliveryOutcome, failureLabel, runLabel, schedulingLabel, type Actor, type Plan, type PlanRow } from './project-plan.ts'
import { matchingRun, PlanRecovery } from './plan-recovery.tsx'
import { DeliveryVersions } from './delivery-versions.tsx'
import { VisualEvidence } from './visual-evidence.tsx'
import { verificationLabels } from './delivery-checks.ts'
import { ProjectMemoryPanel } from './project-memory-panel.tsx'

interface Audit { id?: string; event: string; actor: string; created_at: string; detail?: Record<string, unknown> }
interface Props { request: RemoteRequest; plan: Plan; row: PlanRow; actor: Actor; editable: boolean; task: string; initialRun?: string; open?: ((id: string) => void) | undefined; refresh(): void }

function auditLabel({ id, event, detail }: Audit) {
  const field = (name: string) => typeof detail?.[name] === 'string' ? detail[name] : ''
  if (event === 'candidate_observed') {
    const scope = field('scope')
    const state = field('state')
    const label = Object.hasOwn(verificationLabels, state)
      ? verificationLabels[state as keyof typeof verificationLabels] : '未验证'
    return ['历史代码核验', scope === 'github_merge_group' ? '合并队列' : scope === 'github_push_head' ? '单仓分支' : '',
      '当时' + label, Number.isSafeInteger(detail?.attempt) && '第 ' + detail?.attempt + ' 次任务运行',
      Number.isSafeInteger(detail?.ci_attempt) && '第 ' + detail?.ci_attempt + ' 次 CI 运行',
      hash(id) && '审计凭据 ' + id, '当前结果请在交付页重新核验'].filter(Boolean).join(' · ')
  }
  if (event === 'scheduler_failed') {
    return [failureLabel(field('failure_kind')) || '调度失败', Number.isSafeInteger(detail?.attempt) && `第 ${detail?.attempt} 次运行`,
      field('run_id'), field('node_id'), Number.isSafeInteger(detail?.scheduler_attempt) && `第 ${detail?.scheduler_attempt} 次调度`].filter(Boolean).join(' · ')
  }
  if (!['retry_requested','reassigned'].includes(event)) return event
  const from = field('from_worker_id'), to = field('to_worker_id'), avoid = field('avoid_node_id')
  return [event === 'reassigned' ? '改派' : '重试', Number.isSafeInteger(detail?.attempt) && `第 ${detail?.attempt} 次`,
    from && to && from !== to ? `${from} → ${to}` : to, avoid && `避开 ${avoid}`, field('reason')].filter(Boolean).join(' · ')
}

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

function DeliveryReceipt({ request, realm, task, run }: Pick<Props, 'request' | 'task'> & { run: string; realm: string }) {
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
  return <div className="pm-dlv-receipt"><ShieldIcon size={16}/><span>{message}</span></div>
}

export function PlanEvidence(props: Props) {
  const [attempt, setAttempt] = useState(props.initialRun ?? ''), [epoch, setEpoch] = useState(0)
  const [notice, setNotice] = useState<{ message: string; failed: boolean }>()
  const { b } = props.row
  const reload = () => { setEpoch(x => x + 1); props.refresh() }
  return <div className="pm-evidence" aria-label="执行轨迹与证据">
    {notice ? <p role={notice.failed ? 'alert' : 'status'}>{notice.message}</p> : null}
    <EvidenceRead key={JSON.stringify([props.actor.realm, props.actor.userId, props.plan.project, props.plan.id, props.plan.revision, props.task,
      attempt, epoch, b.run, b.attempt, b.worker, b.node, b.state, b.business, b.updated, b.failure_kind])} {...props}
      attempt={attempt} select={value => { setAttempt(value); setNotice(undefined) }} reload={() => { setNotice(undefined); reload() }}
      finish={(message, failed) => { setAttempt(''); setNotice({ message, failed }); reload() }} />
  </div>
}

function EvidenceRead(props: Props & { attempt: string; select(id: string): void; reload(): void; finish(message: string, failed: boolean): void }) {
  const { request, plan: { project }, actor: { realm }, task, open, attempt, select } = props
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const [memory, setMemory] = useState(false)
  const [result, setResult] = useState<{ snapshot: ExecutionSnapshot; events: Audit[] | null }>()
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller
    setResult(undefined); setError('')
    void Promise.all([readExecution(request, task, attempt, signal), request<{ events: Audit[] }>(`/lumo/api/tasks/${encodeURIComponent(task)}/audit`, { signal, cache: 'no-store' }).catch(() => null)]).then(([snapshot, audit]) => {
      if (signal.aborted) return
      if (snapshot.task.project_id !== project || (snapshot.task.realm !== undefined && snapshot.task.realm !== realm)
        || snapshot.runs.some(r => r.realm !== undefined && r.realm !== realm) || (attempt && snapshot.run?.id !== attempt)) throw new Error('运行记录与当前项目或版本不符')
      const events = Array.isArray(audit?.events) && audit.events.every(e => typeof e.event === 'string' && typeof e.actor === 'string' && typeof e.created_at === 'string') ? audit.events : null
      setResult({ snapshot, events })
    }).catch(reason => { if (!signal.aborted) setError(String(reason)) })
    return () => controller.abort()
  }, [task, request, project, realm, attempt])
  const snapshot = result?.snapshot, run = snapshot?.run
  const current = snapshot && matchingRun({ ...props, snapshot }) ? props.row.b : undefined
  const kind = run?.state === 'FAILED' ? run.failure_kind || current?.failure_kind : undefined
  return <>
    {error ? <p role="alert">{error}</p> : null}
    {!snapshot && !error ? <small>正在核对交付证据…</small> : null}
    {snapshot ? <>
      <div className="pm-line pm-dlv-run-title"><b>{snapshot.task.title}</b><small>{run && run.id !== snapshot.runs[0]?.id ? '历史运行 · 不作为当前验收依据'
        : deliveryOutcome(snapshot.task.business_state, run?.state) || '尚无验收记录'}</small>
        {open ? <button type="button" onClick={() => open(task)}>协作与评审</button> : null}</div>
      {snapshot.runs.length ? <div className="pm-runs" role="group" aria-label="选择运行记录">
        {snapshot.runs.map((r, index) => <button type="button" key={r.id} disabled={busy} aria-pressed={r.id === run?.id}
          data-tone={r.state === 'FAILED' ? 'risk' : undefined} onClick={() => select(index ? r.id : '')}>
          第 {r.attempt} 次 · {r.assigned_node_id || '待分配节点'} · {runLabel(r.state)}{index ? '' : ' · 当前'}
        </button>)}
      </div> : null}
      {run ? <small>{[run.id, run.worker_id, failureLabel(kind)].filter(Boolean).join(' · ')}</small> : null}
      {current && (schedulingLabel(current) || current.avoid_node) ? <p role="status">
        {[schedulingLabel(current), current.avoid_node && `本次避开节点 ${current.avoid_node}`].filter(Boolean).join(' · ')}
      </p> : null}
      {current && (kind === 'node_lost' || kind === 'orphaned') ? <p className="pm-recovery-warning" role="note">
        旧节点可能仍在执行。恢复前请确认旧任务已停止，并核对已写入的数据或已发送的消息，避免重复操作。
      </p> : null}
      {run ? <DeliveryReceipt key={run.id} request={request} realm={realm} task={task} run={run.id} /> : null}
      {snapshot.resultError || snapshot.artifactError ? <p role="alert">{[snapshot.resultError, snapshot.artifactError].filter(Boolean).join(' · ')}</p> : null}
      <div className="pm-dlv-result"><b>执行回执</b>
      <p>{snapshot.result?.summary || '尚无执行回执'}</p>
      {snapshot.result?.manifest_digest ? <small>输出清单 SHA-256 · {snapshot.result.manifest_digest}</small> : null}
      {snapshot.result?.files?.map((f, i) => <small className="pm-dlv-artifact" key={i}><FileTypeIcon path={f.name} size={18}/>受控文件 · {f.name}</small>)}
      {snapshot.artifacts.map(a => <small className="pm-dlv-artifact" key={a.id}><FileTypeIcon path={a.name} size={18}/>{a.name} · {a.sha256 || a.id}</small>)}
      </div>
      {current ? <VisualEvidence {...props} snapshot={snapshot} busy={busy} setBusy={setBusy} /> : null}
      {current ? <DeliveryVersions {...props} snapshot={snapshot} /> : null}
      {open && request === api && current && props.row.done && snapshot.result?.state === 'COMPLETED' ? <section>
        <button type="button" aria-expanded={memory} onClick={() => setMemory(value => !value)}>复用为项目记忆</button>
        {memory ? <ProjectMemoryPanel request={request} scope={props.actor} projectId={project} snapshot={snapshot}
          onOpenTask={value => open(value.id)} /> : null}
      </section> : null}
      {result?.events ? <details><summary>任务审计 · {result.events.length}</summary>{result.events.map((event, i) => <small key={i}>{new Date(event.created_at).toLocaleString()} · {event.actor} · {auditLabel(event)}</small>)}</details> : <small>审计记录不可用</small>}
      <PlanRecovery {...props} snapshot={snapshot} busy={busy} setBusy={setBusy} />
    </> : null}
    <button type="button" disabled={busy} onClick={props.reload}><RefreshIcon/>刷新证据</button>
  </>
}
