import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'

type Request = <T>(path: string, init?: RequestInit) => Promise<T>
interface Actor { realm: string; userId: string }
interface Evidence { task_id: string; run_id: string; artifact_id: string; sha256: string }
interface EvidenceChoice extends Evidence { name: string; task_title: string }
interface EvidencePage { items: EvidenceChoice[]; next_cursor: string }
interface Observation { capability: string; disposition: 'no_effect' | 'reconciled'; statement: string; resource_refs: string[]; evidence: Evidence[] }
interface Delivery {
  contract_digest: string; manifest_digest?: string; resolution_digest?: string
  interruption_digest?: string
  contract: { realm: string; task_id: string; run_id: string; kind: string; responsible_user_id: string; reviewer_user_id: string; capabilities: string[]; execution_context?: { capabilities: string[] }; session_ref: string; node_id: string }
  manifest?: { effects_state: string; artifacts: Array<{ id: string; name: string; sha256: string }> }
  resolution?: { observations: Observation[] }
  interruption?: { contract_digest: string; execution_stopped: boolean; result: { state: string; summary?: string }; effects: unknown[] }
  review?: { verdict: string }
}
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
const explanation = (error: unknown) => error instanceof Error ? error.message : String(error)
const button = 'lumo-button lumo-secondary'

/** Decisions bind the exact frozen inputs, output and independent evidence.
 * The server is authoritative for current role, revocation and artifact checks. */
export function TrustedDeliveryPanel({ request, actor, taskID, runID, run }: { request: Request; actor: Actor; taskID: string; runID: string; run?: { id: string; worker_id?: string; state: string; session_ref?: string; assigned_node_id?: string } | undefined }) {
  const base = `/lumo/api/tasks/${encodeURIComponent(taskID)}/runs/${encodeURIComponent(runID)}/trusted-delivery`
  const [delivery, setDelivery] = useState<Delivery | null>(null), [missing, setMissing] = useState(false)
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const [observations, setObservations] = useState<Observation[]>([])
  const [choices, setChoices] = useState<EvidenceChoice[]>([]), [evidenceCursor, setEvidenceCursor] = useState('')
  const [evidenceBusy, setEvidenceBusy] = useState(false), [evidenceError, setEvidenceError] = useState('')
  const evidenceSequence = useRef(0), evidencePending = useRef(false)
  const sequence = useRef(0), context = useRef(0), pending = useRef(false)
  const valid = useCallback((value: Delivery) => {
    if (!value || !hash(value.contract_digest) || value.contract?.realm !== actor.realm || value.contract.task_id !== taskID || value.contract.run_id !== runID || !Array.isArray(value.contract.capabilities)) throw new Error('交付契约与当前任务不一致。')
    if (value.manifest && (!hash(value.manifest_digest) || !Array.isArray(value.manifest.artifacts))) throw new Error('交付产物清单无效。')
    if (value.interruption && (!hash(value.interruption_digest) || value.interruption.contract_digest !== value.contract_digest || !['FAILED','CANCELLED'].includes(value.interruption.result?.state))) throw new Error('中断记录与执行终态不一致。')
    return value
  }, [actor.realm, taskID, runID])
  const apply = (value: Delivery) => {
    setDelivery(value); setMissing(false)
    const capabilities = [...new Set([...value.contract.capabilities.filter(c => !c.startsWith('deliverable:')), ...(value.contract.execution_context?.capabilities ?? [])])]
    setObservations(value.resolution?.observations ?? capabilities.map(capability => ({ capability, disposition: 'reconciled', statement: '', resource_refs: [], evidence: [{ task_id: '', run_id: '', artifact_id: '', sha256: '' }] })))
  }
  const load = useCallback(async () => {
    const generation = ++sequence.current
    try { const value = valid(await request<Delivery>(base)); if (generation === sequence.current) { apply(value); setError('') } }
    catch (reason) { if (generation === sequence.current) { setDelivery(null); const absent = !!reason && typeof reason === 'object' && 'status' in reason && reason.status === 404; setMissing(absent); if (!absent) setError(explanation(reason)) } }
  }, [request, base, valid])
  useEffect(() => { ++context.current; pending.current = false; setBusy(false); setDelivery(null); setMissing(false); setError(''); setNotice(''); void load(); return () => { ++context.current; ++sequence.current } }, [load, actor.userId])
  const mutate = async (action: string, body: unknown, success: string) => {
    if (pending.current) return
    pending.current = true; setBusy(true); setError(''); setNotice('')
    const generation = context.current
    ++sequence.current
    try { const value = valid(await request<Delivery>(`${base}/${action}`, { method: action === 'prepare' || action === 'result' ? 'PUT' : 'POST', body: JSON.stringify(body) })); if (generation === context.current) { ++sequence.current; apply(value); setNotice(success) } }
    catch (reason) { if (generation === context.current) { await load(); if (generation === context.current) setError(explanation(reason)) } }
    finally { if (generation === context.current) { pending.current = false; setBusy(false) } }
  }
  const reviewer = !!delivery && delivery.contract.reviewer_user_id === actor.userId && delivery.contract.responsible_user_id !== actor.userId
  const canPrepare = run?.id === runID && run.worker_id === `user:${actor.userId}` && ['ASSIGNED', 'QUEUED', 'RUNNING'].includes(run.state)
  const unresolved = !!delivery && !delivery.resolution_digest && (delivery.manifest?.effects_state === 'unobserved' || delivery.interruption?.execution_stopped === true)
  const update = (index: number, patch: Partial<Observation>) => setObservations(rows => rows.map((row, at) => at === index ? { ...row, ...patch } : row))
  const loadEvidence = async (cursor = '') => {
    if (evidencePending.current) return
    const epoch = ++evidenceSequence.current
    evidencePending.current = true; setEvidenceBusy(true); setEvidenceError('')
    try {
      const page = await request<EvidencePage>(`${base}/evidence?${new URLSearchParams({ cursor })}`)
      if (epoch !== evidenceSequence.current) return
      if (!page || typeof page.next_cursor !== 'string' || !Array.isArray(page.items) || !page.items.every(item => item && typeof item.name === 'string' && typeof item.task_title === 'string' && typeof item.task_id === 'string' && item.task_id !== taskID && typeof item.run_id === 'string' && item.run_id !== runID && typeof item.artifact_id === 'string' && hash(item.sha256))) throw new Error('证据目录响应无效。')
      setChoices(previous => [...new Map([...(cursor ? previous : []), ...page.items].map(item => [item.artifact_id, item])).values()]); setEvidenceCursor(page.next_cursor)
    } catch (reason) { if (epoch === evidenceSequence.current) { setEvidenceError(explanation(reason)); if (!cursor) setChoices([]) } }
    finally { if (epoch === evidenceSequence.current) { evidencePending.current = false; setEvidenceBusy(false) } }
  }
  useEffect(() => {
    ++evidenceSequence.current; evidencePending.current = false; setChoices([]); setEvidenceCursor(''); setEvidenceError(''); setEvidenceBusy(false)
    if (reviewer && unresolved) void loadEvidence()
    return () => { ++evidenceSequence.current; evidencePending.current = false }
  }, [request, base, actor.realm, actor.userId, reviewer, unresolved, delivery?.contract_digest])
  const selectEvidence = (index: number, id: string) => {
    const choice = choices.find(item => item.artifact_id === id)
    update(index, { evidence: choice ? [{ task_id: choice.task_id, run_id: choice.run_id, artifact_id: choice.artifact_id, sha256: choice.sha256 }] : [] })
  }
  const sealHuman = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault(); if (!delivery) return
    const fields = new FormData(event.currentTarget)
    void mutate('result', { contract_digest: delivery.contract_digest, result: { task_id: taskID, run_id: runID, state: 'COMPLETED', session_ref: delivery.contract.session_ref, node_id: delivery.contract.node_id, summary: String(fields.get('summary')), files: [{ name: 'delivery.md', media_type: 'text/markdown; charset=utf-8', text: String(fields.get('content')) }] } }, '交付已封存，等待独立审核。')
  }
  return <section className="lumo-cluster-panel" aria-label="可信交付" aria-busy={busy}>
    <div className="lumo-section-title"><b>可信交付</b><button type="button" className={button} disabled={busy} onClick={() => void load()}>刷新交付契约</button></div>
    {error ? <p role="alert">{error}</p> : null}{notice ? <p role="status">{notice}</p> : null}
    {missing ? <><p>此执行尚未冻结交付契约。人工执行须先冻结目标与权限，再开始工作；已有产物的执行不能补签。</p>{canPrepare ? <button className={button} disabled={busy} onClick={() => void mutate('prepare', { kind: 'human', session_ref: run.session_ref || `human:${runID}`, node_id: run.assigned_node_id || '' }, '目标与权限已冻结，可以开始人工执行。')}>开始人工交付</button> : <p>由当前执行负责人在有效执行中准备交付契约。</p>}</> : null}
    {delivery ? <><p>执行负责人：{delivery.contract.responsible_user_id} · 独立审核人：{delivery.contract.reviewer_user_id}</p><details><summary>已冻结的交付版本</summary><pre>{JSON.stringify({ contract_digest: delivery.contract_digest, manifest_digest: delivery.manifest_digest, resolution_digest: delivery.resolution_digest, contract: delivery.contract }, null, 2)}</pre></details>
      {delivery.manifest ? <><p>交付产物已封存 · {delivery.review?.verdict === 'approve' ? '审核通过' : delivery.review?.verdict === 'reject' ? '审核驳回' : '等待独立审核'}</p><ul>{delivery.manifest.artifacts.map(item => <li key={item.id}>{item.name} · {item.sha256}</li>)}</ul></> : delivery.interruption ? <><p>执行已中断：{delivery.interruption.result.state} · {delivery.interruption.result.summary}</p><p>{delivery.interruption.execution_stopped ? '执行端已确认停止。独立证据须证明每项能力均未产生效果，才可重新尝试；已产生效果须另建业务计划或独立补偿。' : '缺少执行停止证明，当前禁止重新尝试。'}</p>{delivery.resolution ? <p>{delivery.resolution.observations.every(row => row.disposition === 'no_effect') ? '已记录独立无效果核查，可在任务详情显式创建新尝试；服务端会再次检查当前权限。' : '核查确认存在效果，当前执行仍禁止整轮重放。'}</p> : null}<details><summary>原始中断与效果记录</summary><pre>{JSON.stringify({ interruption_digest: delivery.interruption_digest, interruption: delivery.interruption }, null, 2)}</pre></details></> : <p>等待执行结果及可核对产物。</p>}
      {delivery.contract.kind === 'human' && !delivery.manifest && !delivery.interruption && delivery.contract.responsible_user_id === actor.userId ? <form onSubmit={sealHuman}><label>交付摘要<textarea name="summary" required maxLength={16000} /></label><label>交付正文<textarea name="content" required rows={8} maxLength={100000} /></label><button className={button} disabled={busy}>封存人工交付</button></form> : null}
      {unresolved ? <p role="status">执行尚无完整外部效果证据。独立审核人须逐项核查，并引用独立证据任务中的审计产物。中断核查不能代替交付验收。</p> : null}
      {reviewer && unresolved ? <form onSubmit={event => { event.preventDefault(); if (!observations.every(row => row.evidence.length && choices.some(choice => choice.artifact_id === row.evidence[0]?.artifact_id && choice.sha256 === row.evidence[0]?.sha256))) { setError('请为每项能力选择当前可用的独立证据。'); return }; void mutate('resolution', { contract_digest: delivery.contract_digest, ...(delivery.interruption ? { interruption_digest: delivery.interruption_digest } : { manifest_digest: delivery.manifest_digest }), observations }, delivery.interruption ? '核查证据已绑定原始中断记录。' : '核查证据已绑定本次交付，仍需独立审核。') }}>
        {observations.map((row, index) => <fieldset key={row.capability} disabled={busy}><legend>核查能力：{row.capability}</legend><label>核查结论<select aria-label={`核查结论 ${row.capability}`} value={row.disposition} onChange={event => update(index, { disposition: event.target.value as Observation['disposition'] })}><option value="reconciled">效果已逐项核对</option><option value="no_effect">确认未产生效果</option></select></label><label>核查说明<textarea required maxLength={8000} aria-label={`核查说明 ${row.capability}`} value={row.statement} onChange={event => update(index, { statement: event.target.value })} /></label><label>核对资源或审计记录（每行一个）<textarea required aria-label={`资源记录 ${row.capability}`} value={row.resource_refs.join('\n')} onChange={event => update(index, { resource_refs: event.target.value.split('\n') })} /></label><label>独立核查证据<select required aria-label={`独立证据 ${row.capability}`} value={choices.some(choice => choice.artifact_id === row.evidence[0]?.artifact_id) ? row.evidence[0]?.artifact_id ?? '' : ''} onChange={event => selectEvidence(index, event.target.value)}><option value="">选择审计产物</option>{choices.map(choice => <option key={choice.artifact_id} value={choice.artifact_id}>{choice.task_title} · {choice.name}</option>)}</select></label>{row.evidence[0]?.artifact_id ? <small>已绑定证据版本 · {row.evidence[0].sha256}</small> : null}</fieldset>)}
        <p>证据目录仅显示你有权查看、由你形成的独立审计产物，自动绑定当前执行版本与文件摘要。</p>
        {evidenceError ? <p role="alert">证据目录暂不可用：{evidenceError}</p> : null}
        {!evidenceBusy && !evidenceError && !choices.length ? <p>暂无可用独立证据。请先在独立审计任务中提交产物，再刷新目录。</p> : null}
        <button type="button" className={button} disabled={evidenceBusy || busy} onClick={() => void loadEvidence()}>刷新证据目录</button>
        {evidenceCursor ? <button type="button" className={button} disabled={evidenceBusy || busy} onClick={() => void loadEvidence(evidenceCursor)}>加载更多证据</button> : null}
        <button className={button} disabled={busy || evidenceBusy || !observations.length || !observations.every(row => row.evidence.length && choices.some(choice => choice.artifact_id === row.evidence[0]?.artifact_id && choice.sha256 === row.evidence[0]?.sha256))}>提交独立核查证据</button>
      </form> : null}
      {reviewer && delivery.manifest ? <div className="lumo-surface-actions">{(['approve','reject'] as const).map(verdict => <button type="button" className={button} key={verdict} disabled={busy || verdict === 'approve' && unresolved} onClick={() => void mutate('review', { contract_digest: delivery.contract_digest, manifest_digest: delivery.manifest_digest, ...(delivery.resolution_digest ? { resolution_digest: delivery.resolution_digest } : {}), verdict }, verdict === 'approve' ? '当前交付版本审核通过。' : '当前交付版本已驳回。')}>{verdict === 'approve' ? '批准当前交付' : '驳回当前交付'}</button>)}</div> : null}
    </> : null}
  </section>
}
