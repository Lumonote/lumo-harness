import { useRef, useState } from 'react'
import { BusyButton } from './surface-shell.tsx'
type Request = <T>(path: string, init?: RequestInit) => Promise<T>
interface Receipt { id: string; connectorId: string; state: string; operation: string; resolution?: string; investigations: unknown[] }
export function FlowEffectPanel({ request, path, attempt }: { request: Request; path: string; attempt: number }) {
 const [receipt,setReceipt]=useState<Receipt|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('')
 const pending=useRef(false),context=useRef(path)
 context.current=path
 const run=async(action:string,fields:Record<string,string>={})=>{
  if(pending.current)return
  pending.current=true;setBusy(true);setError('');setNotice('')
  const current=path
  try {
   const value=await request<Receipt>(path,{method:'POST',body:JSON.stringify({attempt,action,...fields})})
   if(current!==context.current)return
   if(!value||typeof value.id!=='string'||typeof value.connectorId!=='string'||!['running','completed','unknown'].includes(value.state)||!Array.isArray(value.investigations))throw new Error('外部核查回执无效。')
   setReceipt(value);if(action!=='read')setNotice(action==='query'?'已查询提供方并更新核查记录。':'核查已记录。请核对结论，再选择后续业务计划或继续已审批的补偿步骤。')
  }catch(reason){if(current===context.current){setReceipt(null);setError(reason instanceof Error?reason.message:String(reason))}}
  finally{if(current===context.current){pending.current=false;setBusy(false)}}
 }
 return <section aria-label="流程外部效果核查"><p>核查本步骤记录的外部操作，确认是否产生效果。记录核查后仍需显式处理后续流程。</p><BusyButton busy={busy} onClick={()=>void run('read')}>读取本步骤外部回执</BusyButton>
  {error?<p role="alert">{error}</p>:null}{notice?<p role="status">{notice}</p>:null}
  {receipt?<><p>{receipt.connectorId} · {receipt.operation} · {receipt.state} · {receipt.resolution??'待核查'}</p><BusyButton busy={busy} onClick={()=>void run('query')}>查询本步骤提供方结果</BusyButton><details><summary>外部回执与核查历史</summary><pre>{JSON.stringify(receipt,null,2)}</pre></details>
   <form onSubmit={event=>{event.preventDefault();const data=new FormData(event.currentTarget);void run('investigate',Object.fromEntries(['outcome','evidence','note','resourceId'].map(key=>[key,String(data.get(key)??'').trim()])))}}><fieldset disabled={busy||receipt.state==='running'}><legend>记录本步骤核查</legend><label>效果结论<select name="outcome"><option value="inconclusive">证据不足</option><option value="effect_confirmed">确认已产生效果</option><option value="effect_absent">确认未产生效果</option></select></label><label>核查证据<input name="evidence" required maxLength={2048}/></label><label>核查说明<textarea name="note" required maxLength={4096}/></label><label>外部资源<input name="resourceId" maxLength={512}/></label><BusyButton type="submit" busy={busy}>保存本步骤核查</BusyButton></fieldset></form></>:null}
 </section>
}
