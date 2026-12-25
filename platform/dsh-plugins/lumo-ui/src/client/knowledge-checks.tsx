import { useEffect, useRef, useState } from 'react'
import { api } from './api.ts'
import type { KnowledgeSourceSummary, KnowledgeSource, KnowledgeResult, KnowledgeLibraryFile } from './surface-types.ts'
import './workbench-analysis.css'

export function indexIssues(sources: KnowledgeSourceSummary[], files: KnowledgeLibraryFile[]) {
  const problems: string[] = []
  const ids = new Set<string>()
  for (const s of sources) {
    if (ids.has(s.docId)) problems.push(s.title+' · 存在重复来源标识，请检查版本同步')
    ids.add(s.docId)
    if (s.chunkCount === 0) problems.push(s.title+' · 没有可检索分片，请核对正文后重建')
    if (!s.embeddingModel?.trim()) problems.push(s.title+' · 缺少索引模型信息')
  }
  for (const f of files) {
    if (f.extractionState === 'failed') problems.push(f.filename+' · 正文提取失败，请检查格式、加密状态或重新上传')
    if (f.ocrState === 'failed') problems.push(f.filename+' · OCR 失败，请核对扫描件清晰度和识别服务')
  }
  return problems
}

export function IndexDiagnostics({sources,files,reload}:{sources:KnowledgeSourceSummary[]; files: KnowledgeLibraryFile[]; reload():void}) {
  const issues = indexIssues(sources,files)
  return <details className="lumo-analysis">
    <summary>索引诊断 · {issues.length} 项异常</summary>
    <small>检查当前可读目录的 {sources.length} 份来源、{files.length} 份文件。目录状态不代表召回质量。</small>
    {issues.length > 0 && <ol>{issues.map((v,i)=><li key={i}>{v}</li>)}</ol>}
    <button className="lumo-button lumo-secondary" type="button" onClick={reload}>重新检查目录</button>
  </details>
}

type Verdict = '一致' | '原文不匹配' | '版本已变化' | '无法核对'
type Read = (docId: string, signal: AbortSignal) => Promise<KnowledgeSource>
export async function verifyExcerpts(result: KnowledgeResult, sources: KnowledgeSourceSummary[], space: string, signal:AbortSignal, read: Read) {
  const directory = new Map(sources.map(s => [s.docId, s]))
  const groups = [...Map.groupBy(result.hits, h => h.docId)]
  const verdicts: Verdict[] = []
  let next = 0
  const worker = async () => {
    while (next < groups.length) {
      signal.throwIfAborted()
      const [id,hits] = groups[next++]!
      const summary = directory.get(id)
      if (!summary || (space && summary.space!==space) || id==='.' || id==='..' || !id) {
        for (const _ of hits) verdicts.push('无法核对')
        continue
      }
      try {
        const doc = await read(id, signal)
        signal.throwIfAborted()
        if (doc.doc.docId !== id || doc.doc.realm !== summary.realm || doc.doc.space !== summary.space || !Array.isArray(doc.chunks)) throw Error()
        const results = hits.map((hit): Verdict => {
          if (doc.doc.sourceVersion !== hit.sourceVersion || hit.sourceVersion !== summary.sourceVersion) return '版本已变化'
          return hit.text.trim() && doc.chunks.some(c => typeof c?.text === 'string' && c.text.includes(hit.text)) ? '一致' : '原文不匹配'
        })
        verdicts.push(...results)
      } catch {
        signal.throwIfAborted()
        for (const _ of hits) verdicts.push('无法核对')
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(3, groups.length)},worker))
  const count = (v:Verdict) => verdicts.filter(x=>x===v).length
  return { matched:count('一致'), stale:count('版本已变化'), mismatch:count('原文不匹配'), unknown:count('无法核对') }
}

export function RetrievalCheck({result,sources,space}:{result:KnowledgeResult; sources:KnowledgeSourceSummary[]; space:string}) {
  const [target,setTarget] = useState('')
  const [report,setReport] = useState<Awaited<ReturnType<typeof verifyExcerpts>>>()
  const [busy,setBusy] = useState(false)
  const request = useRef<AbortController | undefined>(undefined)
  const version = JSON.stringify(sources.map(s=>[s.realm,s.space,s.docId,s.sourceVersion]))
  useEffect(()=>{
    setReport(undefined); setBusy(false); setTarget('')
    return ()=>request.current?.abort()
  },[result,space,version])
  const check = async () => {
    const controller = new AbortController()
    request.current?.abort()
    request.current = controller
    setBusy(true); setReport(undefined)
    try {
      const summary = await verifyExcerpts(result,sources,space,controller.signal,async (id,signal)=>
        (await api<{source:KnowledgeSource}>('/lumo/api/knowledge/sources/'+encodeURIComponent(id),{signal,cache:'no-store'})).source)
      if (!controller.signal.aborted) setReport(summary)
    } catch { if (!controller.signal.aborted) setReport({matched:0,stale:0,mismatch:0,unknown:result.hits.length}) }
    finally { if (!controller.signal.aborted) setBusy(false) }
  }
  const chosen = sources.find(s=>s.docId===target)
  const rank = result.hits.findIndex(h=>h.docId===target && h.sourceVersion===chosen?.sourceVersion)
  if (!sources.length) return null
  return <details className="lumo-analysis">
    <summary>检索质量与引用核对</summary>
    <div className="lumo-analysis-fields"><label>预期命中的来源<select value={target} onChange={e=>setTarget(e.target.value)}>
      <option value="">选择用于评估的来源</option>{sources.map(s=><option key={s.docId} value={s.docId}>{s.title} · v{s.sourceVersion}</option>)}
    </select></label></div>
    {chosen && <p>{rank < 0 ? '当前版本未命中，请检查检索范围和索引。' : '首个匹配排名第 '+(rank+1)+'，倒数排名 '+(1/(rank+1)).toFixed(3)}</p>}
    <button type="button" className="lumo-button lumo-secondary" disabled={busy || !result.hits.length} onClick={()=>void check()}>{busy ? '正在核对' : '逐条核对原文'}</button>
    {report && <p role="status">原文一致 {report.matched} / {result.hits.length} · 内容不符 {report.mismatch} · 版本变化 {report.stale} · 无法核对 {report.unknown}</p>}
    <small>按可读来源的当前版本逐字比对，不判断回答是否正确。权限不足或来源不可用时单独计数。</small>
  </details>
}
