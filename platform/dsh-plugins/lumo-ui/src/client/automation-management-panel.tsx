import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import './automation-management.css'
type Request = <T>(path: string, init?: RequestInit) => Promise<T>
type Memory = { id: string; label: string; reference: { session_id: string; from_seq: number; to_seq: number }; revokedAt?: string }
type Binding = { id: string; threadId: string; version: string; status: string; remainingRepairs: number; maxRepairAttempts: number; receiptCount: number; capacityReached: boolean; successorReady?: boolean; pending: { event_id: string; state: string; summary: string; actions: string[] }[]; state: { sessionRef: string; successor?: string; predecessor?: string; active?: string; memory?: Memory[]; receipts?: Record<string, { receipt: { event_id: string; state: string; summary: string }; memory?: Memory['reference'][] }>; audit?: { at: string; action: string; reason: string }[] } | null }
const labels: Record<string, string> = { reconcile: '核对持久回执', 'dismiss-unadmitted': '取消准入前占用' }
export function AutomationManagementPanel({ request }: { request: Request }) {
  const [items, setItems] = useState<Binding[]>([]), [selected, setSelected] = useState(''), [reason, setReason] = useState(''), [successor, setSuccessor] = useState(''), [budget, setBudget] = useState('3'), [memoryId, setMemoryId] = useState(''), [memoryLabel, setMemoryLabel] = useState(''), [session, setSession] = useState(''), [from, setFrom] = useState('0'), [to, setTo] = useState('0'), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const epoch = useRef(0), sending = useRef(false)
  const current = items.find(item => item.id === selected)
  async function load() {
    const value = ++epoch.current; setBusy(true); setError('')
    try { const result = await request<{ items: Binding[] }>('/lumo/api/automation-bindings'); if (value !== epoch.current) return; if (!Array.isArray(result.items)) throw Error('自动化列表格式无效'); setItems(result.items); setSelected(previous => result.items.some(item => item.id === previous) ? previous : result.items[0]?.id ?? '') }
    catch (reason) { if (value === epoch.current) { setItems([]); setSelected(''); setError(reason instanceof Error ? reason.message : String(reason)) } }
    finally { if (value === epoch.current) setBusy(false) }
  }
  useEffect(() => { void load(); return () => { epoch.current++ } }, [request])
  // Clear the previous binding before the new inputs become interactive.
  useLayoutEffect(() => {
    setReason(''); setSuccessor(''); setBudget(String(current?.maxRepairAttempts ?? 3))
    setSession(current?.state?.sessionRef ?? ''); setMemoryId(''); setMemoryLabel(''); setFrom('0'); setTo('0')
  }, [selected])
  async function act(action: string, extra: Record<string, unknown> = {}) {
    if (!current || sending.current || !reason.trim()) return
    sending.current = true; setBusy(true); setError(''); const value = epoch.current
    try { await request(`/lumo/api/automation-bindings/${encodeURIComponent(current.id)}`, { method: 'POST', body: JSON.stringify({ action, version: current.version, reason: reason.trim(), ...extra }) }); if (value === epoch.current) await load() }
    catch (failure) { if (value === epoch.current) setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { sending.current = false; if (value === epoch.current) setBusy(false) }
  }
  const disabled = busy || !reason.trim() || !!current?.state?.successor
  return <section className="lumo-automation-management" aria-label="自动化运行管理">
    <header><div><h3>自动化运行管理</h3><p>查看任务回执、修复预算及 Bot 记忆来源。每次变更保留原因和审计。</p></div><button type="button" onClick={() => void load()} disabled={busy}>刷新</button></header>
    {error && <p role="alert">{error}</p>}
    {!busy && !items.length && !error && <p role="status">尚无已配置的自动化绑定。</p>}
    {items.length > 0 && <label>绑定<select aria-label="自动化绑定" value={selected} onChange={event => setSelected(event.target.value)} disabled={busy}>{items.map(item => <option key={item.id} value={item.id}>{item.id} · {item.status === 'archived' ? '已归档' : '启用'} · 待处理 {item.pending.length}</option>)}</select></label>}
    {current && <><p>任务 {current.threadId} · 修复剩余 {current.remainingRepairs}/{current.maxRepairAttempts} · 回执 {current.receiptCount}/1000</p>
      {current.capacityReached && <p role="status">回执容量已满，请归档并创建继承预算的后继绑定。</p>}
      {current.state?.successor && <p>后继绑定：{current.state.successor}{!current.successorReady && <button disabled={busy || !reason.trim()} onClick={() => void act('rotate', { successorId: current.state!.successor })}>恢复后继创建</button>}</p>}
      <label>操作原因<input aria-label="自动化操作原因" value={reason} onChange={event => setReason(event.target.value)} maxLength={1000} disabled={busy} /></label>
      <section aria-label="自动化异常待办"><h4>待处理回执</h4>{current.pending.length === 0 ? <p>没有待核对回执。</p> : current.pending.map(receipt => <article key={receipt.event_id}><b>{receipt.event_id} · {receipt.state}</b><p>{receipt.summary}</p>{receipt.actions.map(action => <button key={action} disabled={disabled} onClick={() => void act(action, { eventId: receipt.event_id })}>{labels[action] ?? action}</button>)}</article>)}</section>
      <div className="lumo-automation-actions"><label>累计修复额度<input aria-label="累计修复额度" type="number" min={1} max={10} value={budget} onChange={event => setBudget(event.target.value)} /></label><button disabled={disabled} onClick={() => void act('budget', { maxRepairAttempts: Number(budget) })}>更新额度</button>{current.status !== 'archived' ? <button disabled={disabled} onClick={() => void act('archive')}>归档绑定</button> : <><label>后继 ID<input aria-label="后继绑定 ID" value={successor} onChange={event => setSuccessor(event.target.value)} maxLength={200} /></label><button disabled={disabled || !successor.trim() || !!current.state?.active} onClick={() => void act('rotate', { successorId: successor.trim() })}>创建后继（继承已用额度）</button></>}</div>
      <section aria-label="Bot 记忆范围"><h4>获准记忆来源</h4>{current.state?.memory?.map(memory => <article key={memory.id}><b>{memory.label}</b><p>{memory.reference.session_id} · 记录 {memory.reference.from_seq}–{memory.reference.to_seq} · {memory.revokedAt ? '已撤销' : '可引用'}</p>{!memory.revokedAt && <button disabled={disabled} onClick={() => void act('memory-revoke', { memoryId: memory.id })}>撤销来源 {memory.label}</button>}</article>)}
        <form onSubmit={event => { event.preventDefault(); void act('memory-add', { memoryId, label: memoryLabel, reference: { session_id: session, from_seq: Number(from), to_seq: Number(to) } }) }}><label>来源 ID<input required value={memoryId} onChange={event => setMemoryId(event.target.value)} maxLength={200} /></label><label>来源说明<input required value={memoryLabel} onChange={event => setMemoryLabel(event.target.value)} maxLength={200} /></label><label>会话 ID<input required value={session} onChange={event => setSession(event.target.value)} maxLength={200} /></label><label>起始记录<input type="number" required min={0} value={from} onChange={event => setFrom(event.target.value)} /></label><label>结束记录<input type="number" required min={Number(from)} max={Number(from) + 199} value={to} onChange={event => setTo(event.target.value)} /></label><button disabled={disabled}>登记记忆范围</button></form>
      </section>
      <details><summary>历史回执与本次引用来源</summary>{Object.values(current.state?.receipts ?? {}).map(item => <article key={item.receipt.event_id}><b>{item.receipt.event_id} · {item.receipt.state}</b><p>{item.receipt.summary}</p>{item.memory?.map((ref, i) => <p key={i}>{ref.session_id} · 记录 {ref.from_seq}–{ref.to_seq}</p>)}</article>)}</details>
      <details><summary>管理审计</summary>{current.state?.audit?.map((entry, i) => <p key={i}>{entry.at} · {entry.action} · {entry.reason}</p>)}</details>
    </>}
  </section>
}
