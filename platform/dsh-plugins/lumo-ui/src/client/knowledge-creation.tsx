import { useEffect, useRef, useState } from 'react'
import { api } from './api.ts'
import { loadCreativeReceipts, openKnowledgeCreation, resumeCreativeConversation, type CreativeKind, type CreativeMaterials, type CreativeReceipt } from './creative-handoff.ts'
import { conversationHost } from './conversation-host.ts'

export interface KnowledgeChoice { docId: string; sourceVersion: number; title: string; text?: string; query?: string; spaces?: string[] }
export function knowledgeChoiceKey(choice: KnowledgeChoice): string { return JSON.stringify([choice.docId, choice.sourceVersion, choice.text ?? '']) }
export function KnowledgeCreationBar({ selected, clear, remove }: { selected: KnowledgeChoice[]; clear(): void; remove(key: string): void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [history, setHistory] = useState<CreativeReceipt[]>([])
  const pending = useRef(false), epoch = useRef(0), selectedRef = useRef(selected); selectedRef.current = selected
  useEffect(() => {
    let active = true
    void api<{ editorIdentity: string }>('/lumo/api/knowledge/library/editor-identity').then(data => loadCreativeReceipts(data.editorIdentity)).then(records => { if (active) setHistory(records) }).catch(reason => { if (active) { setHistory([]); setError(reason instanceof Error ? reason.message : '创作历史暂不可读') } })
    return () => { active = false; epoch.current++ }
  }, [])
  const start = async (kind: CreativeKind) => {
    if (pending.current || !selected.length) return
    const snapshot = selected, generation = ++epoch.current
    pending.current = true; setBusy(true); setError('')
    try {
      const materials = await api<CreativeMaterials>('/lumo/api/knowledge/creative-context', { method: 'POST', body: JSON.stringify({ sources: snapshot }) })
      if (generation !== epoch.current) return
      if (JSON.stringify(snapshot) !== JSON.stringify(selectedRef.current)) throw new Error('已选资料发生变化，请重新开始创作。')
      if (!materials.editorIdentity || !Array.isArray(materials.sources) || materials.sources.length === 0) throw new Error('创作资料响应无效，请重新选择。')
      openKnowledgeCreation(materials, kind)
    } catch (reason) { if (generation === epoch.current) setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { if (generation === epoch.current) { pending.current = false; setBusy(false) } }
  }
  const resume = async (receipt: CreativeReceipt) => {
    const host = conversationHost()
    if (!host) { setError('会话连接尚未就绪'); return }
    try {
      const result = await api<{sessionId: string; workspacePath: string}>(`/lumo/api/creative-history/${receipt.id}/resume`)
      if (host !== conversationHost() || result.sessionId !== receipt.sessionId) throw new Error('连接或创作会话已变化')
      // Native openSession loads a persisted session; it need not already be in the live list.
      if (result.workspacePath !== receipt.workspacePath) throw new Error('创作工作区已变化')
      resumeCreativeConversation(receipt, host)
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
  }
  const reconcile = async (receipt: CreativeReceipt) => {
    if (pending.current) return
    const generation = epoch.current; pending.current = true; setBusy(true); setError('')
    try {
      const result = await api<{record: CreativeReceipt}>(`/lumo/api/creative-history/${receipt.id}/reconcile`, { method: 'POST', body: '{}' })
      if (generation !== epoch.current) return
      if (result.record.id !== receipt.id || result.record.sessionId !== receipt.sessionId) throw new Error('成果记录与创作会话不一致')
      setHistory(rows => rows.map(row => row.id === receipt.id ? result.record : row))
    } catch (reason) { if (generation === epoch.current) setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { if (generation === epoch.current) { pending.current = false; setBusy(false) } }
  }
  const related = selected.length ? history.filter(item => item.sources.some(source => selected.some(choice => choice.docId === source.docId))) : history
  return <section className='lumo-cluster-panel' aria-label='用资料创作' aria-busy={busy}>
    <div className='lumo-section-title'><b>用所选资料生成 · {selected.length}/20</b>{selected.length ? <button type='button' className='lumo-quiet' disabled={busy} onClick={clear}>清空选择</button> : null}</div>
    {selected.length ? <ul>{selected.map(choice => <li key={knowledgeChoiceKey(choice)}>{choice.title} · v{choice.sourceVersion} · {choice.query ? '片段' : '全文'}<button type='button' className='lumo-quiet' disabled={busy} aria-label={`移除资料 ${choice.title}`} onClick={() => remove(knowledgeChoiceKey(choice))}>移除</button></li>)}</ul> : <p>从检索结果、来源目录或文件资料勾选内容，再选择产物类型。</p>}
    <div className='lumo-surface-actions'>{([['report', '生成报告'], ['presentation', '生成 PPT'], ['design', '生成设计稿']] as const).map(([kind, label]) => <button type='button' key={kind} className='lumo-button lumo-secondary' disabled={!selected.length || busy} onClick={() => void start(kind)}>{label}</button>)}</div>
    {error ? <p role='alert'>{error}</p> : null}
    {related.length ? <details><summary>关联创作与成果 · {related.length}</summary><p>由服务端核对执行结果与实际文件，保留每版源文件、预览和导出。</p><ul>{related.map(item => <li key={item.id}><button type='button' className='lumo-quiet' onClick={() => void resume(item)}>{item.title} · 继续编辑</button> · {{ preparing: '等待执行', running: '生成中', completed: '成果已验证', failed: '生成失败或成果待核对' }[item.state]} · {item.workspacePath}/{item.outputDirectory}/ <button type='button' disabled={busy} className='lumo-quiet' onClick={() => void reconcile(item)}>核对成果</button>{item.error ? <p role='status'>{item.error}</p> : null}{item.versions.map(version => <details key={version.version}><summary>版本 {version.version} · {version.digest.slice(0, 12)}</summary><ul>{version.files.map((file, index) => <li key={file.path}><a href={`/lumo/api/creative-history/${item.id}/content?version=${version.version}&file=${index}`}>{file.role === 'source' ? '可编辑源文件' : file.role === 'preview' ? '预览' : '导出'} · {file.path}</a> · {file.bytes} B · {file.sha256.slice(0, 12)}</li>)}</ul></details>)}</li>)}</ul></details> : null}
  </section>
}
