import { useEffect, useRef, useState } from 'react'
type Request = <T>(path: string, init?: RequestInit) => Promise<T>
interface Receipt { id: string; connectorId: string; connectorVersion: number; operation: string; state: string; resolution?: string; resourceId?: string; investigations: Array<{ outcome: string; evidence: string; note: string; resourceId?: string; actor: string; at: string }>; result?: unknown }
interface Page { items: Receipt[]; nextCursor?: string }
const base = '/lumo/api/connector-executions', button = 'lumo-button lumo-secondary'
const valid = (receipt: Receipt, id?: string) => { if (!receipt || !/^[a-f0-9]{40}$/u.test(receipt.id) || id && id !== receipt.id || !['running','completed','unknown'].includes(receipt.state) || !Array.isArray(receipt.investigations)) throw new Error('外部操作回执无效。'); return receipt }
export function ConnectorRecoveryPanel({ request, scope, onCompensate }: { request: Request; scope: string; onCompensate: (receipt: { id: string; connectorId: string; operation: string }) => void }) {
  const [page, setPage] = useState<Page>({ items: [] }), [selected, setSelected] = useState<Receipt | null>(null)
  const [receiptID, setReceiptID] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false)
  const epoch = useRef(0), identity = useRef(0), pending = useRef(false)
  const run = async (work: () => Promise<void>) => { if (pending.current) return; const context = identity.current; pending.current = true; setBusy(true); setError(''); try { await work() } catch (reason) { if (context === identity.current) { setSelected(null); setPage({items:[]}); setError(reason instanceof Error ? reason.message : String(reason)) } } finally { if (context === identity.current) { pending.current = false; setBusy(false) } } }
  const load = (cursor = '') => run(async () => { const generation = ++epoch.current; const value = await request<Page>(`${base}/unresolved?limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`); if (!value || !Array.isArray(value.items)) throw new Error('核查队列无效。'); value.items.forEach(item => valid(item)); if (generation === epoch.current) setPage(value) })
  const inspect = (id: string) => run(async () => { const generation = ++epoch.current; setSelected(null); setNotice(''); if (!/^[a-f0-9]{40}$/u.test(id)) throw new Error('请输入有效的外部执行回执标识。'); const value = valid(await request<Receipt>(`${base}/${id}`),id); if (generation === epoch.current) { setSelected(value); setReceiptID(id) } })
  useEffect(() => { ++identity.current; ++epoch.current; pending.current = false; setBusy(false); setPage({items:[]}); setSelected(null); setReceiptID(''); setError(''); setNotice(''); void load(); return () => { ++identity.current; ++epoch.current } }, [request,scope])
  const mutate = (action: string, body: unknown) => run(async () => { if (!selected) return; const generation = ++epoch.current, id = selected.id; const value = valid(await request<Receipt>(`${base}/${id}/${action}`, { method: 'POST', body: JSON.stringify(body) }),id); if (generation === epoch.current) { setSelected(value); setNotice(action === 'query' ? '已查询提供方并追加核查记录。' : '人工核查已保存；原执行状态与幂等键保持封存。') } })
  return <section className="lumo-section" aria-label="外部操作核查" aria-busy={busy}>
    <h2>外部操作核查</h2><p>显示当前用户与项目范围的未知执行。会话或流程产生的回执请在原执行入口核查。</p>
    {error ? <p role="alert">{error}</p> : null}{notice ? <p role="status">{notice}</p> : null}
    <button className={button} disabled={busy} onClick={() => void load()}>刷新待核查操作</button><ul>{page.items.map(item => <li key={item.id}>{item.connectorId} · {item.operation} · {item.state}<button className={button} disabled={busy} onClick={() => void inspect(item.id)}>核查 {item.id}</button></li>)}</ul>
    {page.nextCursor ? <button className={button} disabled={busy} onClick={() => void load(page.nextCursor)}>下一页待核查操作</button> : null}
    <form onSubmit={event => { event.preventDefault(); void inspect(receiptID) }}><label>外部执行回执<input required pattern="[a-f0-9]{40}" value={receiptID} onChange={event => setReceiptID(event.target.value.trim())} /></label><button className={button} disabled={busy}>读取操作回执</button></form>
    {selected ? <div><h3>{selected.connectorId} · {selected.operation} · v{selected.connectorVersion}</h3><p>原执行：{selected.state} · 核查结论：{selected.resolution ?? '尚未确认'}{selected.resourceId ? ` · 资源 ${selected.resourceId}` : ''}</p>
      <button className={button} disabled={busy} onClick={() => void mutate('query',{})}>查询提供方执行结果</button>
      <details><summary>回执与核查历史</summary><pre>{JSON.stringify(selected,null,2)}</pre></details>
      <form key={selected.id} onSubmit={event => { event.preventDefault(); const fields = new FormData(event.currentTarget); void mutate('investigate',{outcome:String(fields.get('outcome')),evidence:String(fields.get('evidence')).trim(),note:String(fields.get('note')).trim(),...(fields.get('resourceId')?{resourceId:String(fields.get('resourceId')).trim()}:{})}) }}><fieldset disabled={busy || selected.state === 'running'}><legend>记录人工核查</legend><label>操作核查结论<select name="outcome"><option value="inconclusive">证据不足</option><option value="effect_confirmed">确认已产生效果</option><option value="effect_absent">确认未产生效果</option></select></label><label>核查证据<input name="evidence" required maxLength={2048} /></label><label>核查说明<textarea name="note" required maxLength={4096} /></label><label>外部资源标识<input name="resourceId" maxLength={512} /></label><button className={button}>保存操作核查</button></fieldset></form>
      {selected.state !== 'running' && selected.resolution === 'effect_confirmed' ? <button className={button} disabled={busy} onClick={() => onCompensate(selected)}>准备独立补偿请求</button> : null}
    </div> : null}
  </section>
}
