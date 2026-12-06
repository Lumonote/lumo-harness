import { useEffect, useRef, useState } from 'react'
import { api } from './api.ts'
import { creativeReceipts, openKnowledgeCreation, type CreativeKind, type CreativeMaterials, type CreativeReceipt } from './creative-handoff.ts'
import { conversationHost } from './conversation-host.ts'
import { CLOSE_EVENT, setQuerySurface } from './surface-navigation.ts'

export interface KnowledgeChoice { docId: string; sourceVersion: number; title: string; text?: string; query?: string; spaces?: string[] }
export function knowledgeChoiceKey(choice: KnowledgeChoice): string { return JSON.stringify([choice.docId, choice.sourceVersion, choice.text ?? '']) }
export function KnowledgeCreationBar({ selected, clear, remove }: { selected: KnowledgeChoice[]; clear(): void; remove(key: string): void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [history, setHistory] = useState<CreativeReceipt[]>([])
  const pending = useRef(false), epoch = useRef(0), selectedRef = useRef(selected); selectedRef.current = selected
  useEffect(() => {
    let active = true
    void api<{ editorIdentity: string }>('/lumo/api/knowledge/library/editor-identity').then(data => { if (active) setHistory(creativeReceipts(data.editorIdentity)) }).catch(() => { if (active) setHistory([]) })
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
  const resume = (receipt: CreativeReceipt) => {
    const host = conversationHost()
    if (!host?.sessions.list.getSnapshot().byId[receipt.sessionId]) { setError('此创作会话当前不可用，请在原工作区的会话记录中查找。'); return }
    host.uiWorkspace.openSession(receipt.sessionId); host.layout.selectPanel(null); setQuerySurface(null); window.dispatchEvent(new Event(CLOSE_EVENT))
  }
  const related = selected.length ? history.filter(item => item.sources.some(source => selected.some(choice => choice.docId === source.docId))) : history
  return <section className='lumo-cluster-panel' aria-label='用资料创作' aria-busy={busy}>
    <div className='lumo-section-title'><b>用所选资料生成 · {selected.length}/20</b>{selected.length ? <button type='button' className='lumo-quiet' disabled={busy} onClick={clear}>清空选择</button> : null}</div>
    {selected.length ? <ul>{selected.map(choice => <li key={knowledgeChoiceKey(choice)}>{choice.title} · v{choice.sourceVersion} · {choice.query ? '片段' : '全文'}<button type='button' className='lumo-quiet' disabled={busy} aria-label={`移除资料 ${choice.title}`} onClick={() => remove(knowledgeChoiceKey(choice))}>移除</button></li>)}</ul> : <p>从检索结果、来源目录或文件资料勾选内容，再选择产物类型。</p>}
    <div className='lumo-surface-actions'>{([['report', '生成报告'], ['presentation', '生成 PPT'], ['design', '生成设计稿']] as const).map(([kind, label]) => <button type='button' key={kind} className='lumo-button lumo-secondary' disabled={!selected.length || busy} onClick={() => void start(kind)}>{label}</button>)}</div>
    {error ? <p role='alert'>{error}</p> : null}
    {related.length ? <details><summary>关联创作会话 · {related.length}</summary><p>打开会话查看实际成果、继续修改并核对来源。</p><ul>{related.map(item => <li key={item.id}><button type='button' className='lumo-quiet' onClick={() => resume(item)}>{item.title}</button> · {item.workspacePath}/{item.outputDirectory}/ · {new Date(item.createdAt).toLocaleString('zh-CN')}</li>)}</ul></details> : null}
  </section>
}
