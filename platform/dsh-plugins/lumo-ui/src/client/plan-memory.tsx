import { useEffect, useRef, useState } from 'react'
import { executionID, type RemoteRequest } from './chat-remote-api.ts'
import { type Actor } from './project-plan.ts'
import type { ProjectDirectoryResponse } from './project-directory-panel.tsx'

interface Memory {
  id: string; realm: string; project_id: string; state: string; title: string; text: string
  revision: number; task_id: string; run_id: string; source_sha256: string; reviewed_by?: string
}

async function published(request: RemoteRequest, actor: Actor, project: string, query: string, cursor: string, signal: AbortSignal) {
  if (!executionID(project) || project === '.' || project === '..') throw Error('来源项目无效')
  const params = new URLSearchParams({ state: 'published', limit: '20', q: query, ...(cursor ? { cursor } : {}) })
  const result = await request<{ memories: Memory[]; next_cursor: string }>(
    `/lumo/api/projects/${encodeURIComponent(project)}/memories?${params}`, { signal, cache: 'no-store' })
  if (!Array.isArray(result.memories) || typeof result.next_cursor !== 'string' || !result.memories.every(m =>
    m.realm === actor.realm && m.project_id === project && m.state === 'published' && executionID(m.id) && executionID(m.task_id)
    && executionID(m.run_id) && Number.isSafeInteger(m.revision) && m.revision > 0 && /^[a-f0-9]{64}$/u.test(m.source_sha256)
    && typeof m.title === 'string' && typeof m.text === 'string')) throw Error('项目记忆与当前授权范围不符')
  return result
}

type Props = { request: RemoteRequest; project: string; actor: Actor }
export function PlanMemory(props: Props) {
  const [expanded, setExpanded] = useState(false)
  return <details onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary>项目决策与经验</summary>
    {expanded ? <MemorySearch {...props} /> : null}
  </details>
}

function MemorySearch({ request, project, actor }: Props) {
  const [source, setSource] = useState(project)
  const [directory, setDirectory] = useState<ProjectDirectoryResponse>()
  const [offset, setOffset] = useState<number>()
  const [error, setError] = useState('')
  useEffect(() => {
    if (offset === undefined) return
    const controller = new AbortController()
    const { signal } = controller
    setError(''); setDirectory(undefined); setSource(project)
    void request<ProjectDirectoryResponse>(`/lumo/api/projects/directory?status=active&limit=20&offset=${offset}&sort=recent`, { signal }).then(value => {
      if (value.viewer?.realm !== actor.realm || value.viewer.userId !== actor.userId || !Array.isArray(value.projects)) throw Error('来源账号已变化')
      if (!signal.aborted) setDirectory(value)
    }).catch(e => { if (!signal.aborted) setError(String(e)) })
    return () => controller.abort()
  }, [offset, actor.realm, actor.userId, request, project])
  return <>
    <div className="pm-actions">
      {directory ? <>
        <label>经验来源<select value={source} onChange={e => setSource(e.target.value)}>
          <option value={project}>当前项目</option>
          {directory.projects.filter(p => p.id !== project && p.status === 'active').map(p => <option key={p.id} value={p.id}>{p.name} · {p.id}</option>)}
        </select></label>
        {offset ? <button type="button" onClick={() => setOffset(offset - 20)}>上一页项目</button> : null}
        {directory.hasMore ? <button type="button" onClick={() => setOffset((offset ?? 0) + 20)}>下一页项目</button> : null}
      </> : <button type="button" onClick={() => setOffset(0)}>查阅其他项目</button>}
    </div>
    {error ? <p role="alert">{error}</p> : null}
    <PublishedResults key={source} project={source} actor={actor} request={request} />
  </>
}

function PublishedResults({ request, project, actor }: Props) {
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState<{ term: string; cursors: string[] }>()
  const [result, setResult] = useState<Awaited<ReturnType<typeof published>>>()
  const [error, setError] = useState('')
  const [reference, setReference] = useState('')
  const citing = useRef<AbortController | null>(null)
  useEffect(() => {
    if (!search) return
    const controller = new AbortController()
    const { signal } = controller
    let busy = false
    const refresh = async () => {
      if (busy || signal.aborted) return
      citing.current?.abort()
      busy = true
      try {
        const data = await published(request, actor, project, search.term, search.cursors.at(-1) ?? '', signal)
        if (!signal.aborted) { setResult(data); setError(''); setReference('') }
      } catch (e) {
        if (!signal.aborted) { setError(String(e)); setResult(undefined); setReference('') }
      } finally { busy = false }
    }
    setResult(undefined); setReference(''); setError('')
    void refresh()
    window.addEventListener('focus', refresh)
    const timer = window.setInterval(() => { if (!document.hidden) void refresh() }, 20000)
    return () => { controller.abort(); citing.current?.abort(); window.removeEventListener('focus', refresh); window.clearInterval(timer) }
  }, [request, search, project, actor.realm, actor.userId])
  // Resolve again after explicit selection. The reference contains no title or body.
  const cite = async (item: Memory) => {
    if (!search) return
    const selection = search
    citing.current?.abort()
    const controller = new AbortController()
    citing.current = controller
    try {
      const fresh = await published(request, actor, project, selection.term, selection.cursors.at(-1) ?? '', controller.signal)
      if (controller.signal.aborted) return
      const current = fresh.memories.find(m => m.id === item.id && m.revision === item.revision && m.source_sha256 === item.source_sha256)
      if (!current) throw Error('记忆已变更、撤回或无权访问')
      setReference(`${project} / ${item.id} v${item.revision} · SHA-256 ${item.source_sha256}`)
    } catch (e) { if (!controller.signal.aborted) { setResult(undefined); setReference(''); setError(String(e)) } }
  }
  return <>
    <div className="pm-actions">
      <input type="search" placeholder="搜索已发布记忆" aria-label="搜索已发布记忆" maxLength={500} value={query} onChange={e => setQuery(e.target.value)} />
      <button type="button" onClick={() => setSearch({ term: query.trim(), cursors: [] })}>检索</button>
    </div>
    {error ? <p role="alert">{error}</p> : null}
    {reference ? <label>来源引用<input readOnly value={reference} onFocus={e => e.target.select()} /></label> : null}
    {result?.memories.length === 0 ? <small>没有可见的匹配记录</small> : null}
    {result?.memories.map(m => <article key={m.id}>
      <b>{m.title}</b><small>v{m.revision} · {m.task_id} · {m.run_id} · {m.reviewed_by}</small><p>{m.text}</p>
      <button type="button" onClick={() => void cite(m)}>核对来源并生成引用</button>
    </article>)}
    {search && result ? <div className="pm-actions">
      {search.cursors.length ? <button type="button" onClick={() => setSearch({ ...search, cursors: search.cursors.slice(0, -1) })}>上一页</button> : null}
      {result.next_cursor ? <button type="button" onClick={() => setSearch({ ...search, cursors: [...search.cursors, result.next_cursor] })}>下一页</button> : null}
    </div> : null}
  </>
}
