import { useEffect, useRef, useState } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import { AgentMarkdown } from './agent-chat-message.tsx'
import { RefreshIcon } from './chat-icons.tsx'
import { executionID, type ExecutionSnapshot, type ExecutionTask, type RemoteChatScope, type RemoteRequest } from './chat-remote-api.ts'
import { RunReviewPanel, type ReviewWorker } from './run-review-panel.tsx'
import { readDraft, writeDraft } from './conversation-drafts.ts'
import { ApiError } from './api.ts'

interface ProjectMemory {
  id: string; realm: string; project_id: string; space_id: string; task_id: string; run_id: string; artifact_id?: string
  title: string; text: string; state: 'candidate' | 'published' | 'withdrawn' | 'superseded'; revision: number
  source_sha256: string; author: string; reviewed_by?: string; updated_at: string; withdraw_reason?: string
  retrieval?: { matched_by: Array<'keyword' | 'semantic' | 'task'>; score: number; keyword_score: number; semantic_score?: number; task_related: boolean }
  citation?: { memory_id: string; revision: number; task_id: string; run_id: string; artifact_id?: string; source_sha256: string; reviewed_by: string }
}
interface MemoryPage {
  memories: ProjectMemory[]; next_cursor: string
  semantic_status?: 'available' | 'unavailable'; searched_candidates?: number; truncated?: boolean
  conflicts?: Array<{ memory_ids: string[]; reason: string; status: 'needs_authorized_review' }>
}
interface Space { spaceId: string; name: string }
interface CandidateReceipt { request_key: string; task_id: string; run_id: string; artifact_id?: string; space_id: string; title: string; text: string }
interface Props { request: RemoteRequest; scope: RemoteChatScope | Pick<RemoteChatScope, 'realm' | 'userId' | 'connectionId'>; projectId: string; snapshot: ExecutionSnapshot; onOpenTask: (task: ExecutionTask) => void }
const stateLabels = { published: '已发布', candidate: '候选', withdrawn: '已撤回', superseded: '已替代' }
const matchLabels = { keyword: '关键词', semantic: '语义', task: '当前任务' }
const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason)
function validSearchPage(page: MemoryPage): boolean {
  return ['available', 'unavailable'].includes(page.semantic_status ?? '') && Number.isSafeInteger(page.searched_candidates) && page.searched_candidates! >= 0 && typeof page.truncated === 'boolean'
    && page.memories.every(m => m.state === 'published' && m.retrieval && Number.isFinite(m.retrieval.score) && Array.isArray(m.retrieval.matched_by) && m.retrieval.matched_by.every(key => Object.hasOwn(matchLabels, key))
      && m.citation?.memory_id === m.id && m.citation.revision === m.revision && m.citation.task_id === m.task_id && m.citation.run_id === m.run_id && m.citation.source_sha256 === m.source_sha256
      && (m.citation.artifact_id ?? '') === (m.artifact_id ?? '') && typeof m.citation.reviewed_by === 'string')
    && Array.isArray(page.conflicts) && page.conflicts.every(c => c && c.status === 'needs_authorized_review' && typeof c.reason === 'string' && Array.isArray(c.memory_ids) && c.memory_ids.length >= 2 && c.memory_ids.every(id => page.memories.some(m => m.id === id)))
}

/** Shared memory is always read through the current project's server policy.
 * Candidate creation is separate from delivery review and publication. */
export function ProjectMemoryPanel(props: Props) {
  const { scope, projectId, snapshot } = props
  const key = JSON.stringify([scope.connectionId, scope.realm, scope.userId, projectId, snapshot.task.id, snapshot.run?.id])
  return <ScopedProjectMemoryPanel key={key} {...props} />
}

function ScopedProjectMemoryPanel({ request, scope, projectId, snapshot, onOpenTask }: Props) {
  const base = `/lumo/api/projects/${encodeURIComponent(projectId)}/memories`
  const draftKey = JSON.stringify(['project-memory', scope.connectionId, scope.realm, scope.userId, projectId, snapshot.task.id, snapshot.run?.id])
  const [candidateReceipt, setCandidateReceipt] = useState<CandidateReceipt | null>(() => {
    const saved = readDraft<CandidateReceipt | null>(draftKey, 'submission', null)
    return saved && executionID(saved.request_key) && saved.task_id === snapshot.task.id && saved.run_id === snapshot.run?.id && executionID(saved.space_id) && typeof saved.title === 'string' && typeof saved.text === 'string' && (!saved.artifact_id || executionID(saved.artifact_id)) ? saved : null
  })
  const [page, setPage] = useState<MemoryPage>({ memories: [], next_cursor: '' })
  const [query, setQuery] = useState(''), [state, setState] = useState<ProjectMemory['state']>('published'), [cursor, setCursor] = useState(''), [previous, setPrevious] = useState<string[]>([])
  const [loading, setLoading] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState(''), [revision, setRevision] = useState(0)
  const [spaces, setSpaces] = useState<Space[]>([]), [spacesError, setSpacesError] = useState(''), [spaceId, setSpaceId] = useState(candidateReceipt?.space_id ?? '')
  const [workers, setWorkers] = useState<ReviewWorker[]>([]), [workersError, setWorkersError] = useState('')
  const [candidateOpen, setCandidateOpen] = useState(!!candidateReceipt), [artifactId, setArtifactId] = useState(candidateReceipt?.artifact_id ?? '')
  const [title, setTitle] = useState(candidateReceipt?.title ?? snapshot.task.title), [text, setText] = useState(candidateReceipt?.text ?? snapshot.result?.summary ?? '')
  const [withdraw, setWithdraw] = useState<ProjectMemory>(), [reason, setReason] = useState('')
  const mounted = useRef(true), pending = useRef(false)
  const valid = (memory: ProjectMemory): boolean => !!memory && executionID(memory.id) && executionID(memory.space_id) && executionID(memory.task_id) && executionID(memory.run_id) && memory.realm === scope.realm && memory.project_id === projectId && typeof memory.title === 'string' && typeof memory.text === 'string' && Object.hasOwn(stateLabels, memory.state) && Number.isSafeInteger(memory.revision) && memory.revision > 0
  const completed = snapshot.run?.state === 'COMPLETED' && !!snapshot.result
  const textBytes = new TextEncoder().encode(text.trim()).byteLength
  const candidateValid = spaces.some(space => space.spaceId === spaceId) && !!title.trim() && [...title.trim()].length <= 240 && textBytes > 0 && textBytes <= 16 * 1024
  const candidateLocked = busy || candidateReceipt !== null
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    const controller = new AbortController(); let inflight = false, ready = false
    setLoading(true); setError(''); setPage({ memories: [], next_cursor: '' })
    const searching = state === 'published' && !!query.trim()
    const queryParams = new URLSearchParams(searching ? { q: query.trim(), task_id: snapshot.task.id, limit: '20' } : { state, q: query, limit: '20', ...(cursor ? { cursor } : {}) })
    const refresh = async () => {
      if (inflight || controller.signal.aborted) return
      inflight = true
      try {
        const value = await request<MemoryPage>(`${base}${searching ? '/search' : ''}?${queryParams}`, { signal: controller.signal })
        if (!Array.isArray(value.memories) || !value.memories.every(valid) || typeof value.next_cursor !== 'string' || searching && !validSearchPage(value)) throw new Error('项目记忆响应与当前范围不匹配')
        if (!controller.signal.aborted) { setPage(value); setError('') }
      } catch (value) {
        if (!controller.signal.aborted) { setPage({ memories: [], next_cursor: '' }); setWithdraw(undefined); setError(message(value)) }
      } finally { inflight = false; if (!controller.signal.aborted) setLoading(false) }
    }
    const refreshVisible = () => { if (ready && !document.hidden) void refresh() }
    const debounce = searching ? window.setTimeout(() => { ready = true; void refresh() }, 300) : undefined
    if (debounce === undefined) { ready = true; void refresh() }
    const timer = window.setInterval(refreshVisible, 15000)
    window.addEventListener('focus', refreshVisible); document.addEventListener('visibilitychange', refreshVisible)
    return () => { controller.abort(); window.clearTimeout(debounce); window.clearInterval(timer); window.removeEventListener('focus', refreshVisible); document.removeEventListener('visibilitychange', refreshVisible) }
  }, [request, base, scope.realm, scope.userId, snapshot.task.id, query, state, cursor, revision])
  useEffect(() => {
    if (!candidateOpen) return
    const controller = new AbortController(); setSpacesError('')
    void request<{ spaces: Space[] }>(`/lumo/api/projects/${encodeURIComponent(projectId)}/spaces`, { signal: controller.signal }).then(value => {
      if (!Array.isArray(value.spaces) || !value.spaces.every(space => executionID(space.spaceId) && typeof space.name === 'string')) throw new Error('知识空间目录无效')
      if (!controller.signal.aborted) { setSpaces(value.spaces); setSpaceId(previous => value.spaces.some(space => space.spaceId === previous) ? previous : value.spaces[0]?.spaceId ?? '') }
    }).catch(value => { if (!controller.signal.aborted) { setSpaces([]); setSpacesError(message(value)) } })
    return () => controller.abort()
  }, [request, projectId, candidateOpen])
  useEffect(() => {
    if (!completed) return
    const controller = new AbortController()
    void request<{ workers: ReviewWorker[] }>('/lumo/api/workers', { signal: controller.signal }).then(value => {
      if (!Array.isArray(value.workers) || !value.workers.every(worker => executionID(worker.worker_id) && typeof worker.eligible === 'boolean')) throw new Error('审核执行者目录无效')
      if (!controller.signal.aborted) { setWorkers(value.workers); setWorkersError('') }
    }).catch(value => { if (!controller.signal.aborted) { setWorkers([]); setWorkersError(message(value)) } })
    return () => controller.abort()
  }, [request, completed])
  const changeState = (value: ProjectMemory['state']) => { setState(value); setCursor(''); setPrevious([]); setWithdraw(undefined) }
  const mutate = async (path: string, body: unknown, success: string, nextState?: ProjectMemory['state']) => {
    if (pending.current) return
    pending.current = true; setBusy(true); setError(''); setNotice('')
    try {
      let payload = body
      if (path === base) {
        const receipt = candidateReceipt ?? { ...(body as Omit<CandidateReceipt, 'request_key'>), request_key: crypto.randomUUID() }
        if (!writeDraft(draftKey, 'submission', receipt)) throw new Error('无法保存候选提交凭据，尚未提交。请恢复浏览器存储后重试。')
        setCandidateReceipt(receipt); payload = receipt
      }
      const memory = await request<ProjectMemory>(path, { method: 'POST', body: JSON.stringify(payload) })
      if (!valid(memory)) throw new Error('服务器未返回匹配的记忆记录，请刷新核对')
      if (path === base) {
        const submitted = payload as CandidateReceipt
        if (memory.task_id !== submitted.task_id || memory.run_id !== submitted.run_id || memory.space_id !== submitted.space_id || (memory.artifact_id ?? '') !== (submitted.artifact_id ?? '')) throw new Error('记忆候选来源与提交凭据不匹配，请重试核对')
        if (!writeDraft(draftKey, 'submission', undefined)) throw new Error('服务器已保存候选，但本机凭据未清理；重试会核对同一条记录。')
      }
      if (!mounted.current) return
      if (path === base) setCandidateReceipt(null)
      setNotice(success); setCandidateOpen(false); setWithdraw(undefined); setReason(''); setRevision(value => value + 1)
      if (nextState) changeState(nextState)
    } catch (value) {
      if (path === base && !candidateReceipt && value instanceof ApiError && [400, 401, 403, 404, 422].includes(value.status) && writeDraft(draftKey, 'submission', undefined) && mounted.current) setCandidateReceipt(null)
      if (mounted.current) setError(message(value))
    }
    finally { pending.current = false; if (mounted.current) setBusy(false) }
  }
  return <section className="lumo-project-memory" aria-label="项目记忆">
    <header className="lumo-chat-remote-toolbar"><b>项目记忆</b><Button size="sm" aria-label="刷新项目记忆" title="刷新" disabled={loading || busy} onClick={() => setRevision(value => value + 1)}><RefreshIcon size={15} /></Button></header>
    {error ? <p role="alert">{error}</p> : null}{notice ? <small role="status">{notice}</small> : null}
    <div className="lumo-memory-filters"><Input className="lumo-native-content" aria-label="搜索项目记忆" placeholder="搜索记忆" maxLength={500} value={query} onChange={event => { setQuery(event.target.value); setCursor(''); setPrevious([]) }} /><select aria-label="项目记忆状态" value={state} onChange={event => changeState(event.target.value as ProjectMemory['state'])}>{Object.entries(stateLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></div>
    {loading ? <small role="status">正在读取记忆…</small> : !page.memories.length && !error ? <small>当前没有可见的{stateLabels[state]}记忆。</small> : null}
    {page.semantic_status === 'unavailable' ? <p role="status">语义检索暂不可用，当前显示关键词与任务关联结果。</p> : null}
    {page.truncated ? <p role="status">已检索 {page.searched_candidates} 条可读记忆；已达到扫描上限，结果可能不完整。</p> : null}
    {page.conflicts?.length ? <aside aria-label="记忆冲突候选"><b>待授权审核</b>{page.conflicts.map((conflict, index) => <p key={index}>{conflict.reason} <small>{conflict.memory_ids.map(id => { const memory = page.memories.find(m => m.id === id)!; return `${memory.title} (${id} v${memory.revision})` }).join(' / ')}</small></p>)}</aside> : null}
    {page.memories.map(memory => <article key={memory.id} className="lumo-memory-entry">
      <details><summary>{memory.title} <small>v{memory.revision} · {stateLabels[memory.state]}</small></summary><AgentMarkdown text={memory.text} /><small>来源：{memory.task_id} / {memory.run_id} · {memory.space_id}</small>{memory.source_sha256 ? <small title={memory.source_sha256}>摘要：{memory.source_sha256.slice(0, 20)}</small> : null}{memory.reviewed_by ? <small>审核：{memory.reviewed_by}</small> : null}{memory.withdraw_reason ? <p>撤回原因：{memory.withdraw_reason}</p> : null}</details>
      {memory.retrieval ? <small>召回依据：{memory.retrieval.matched_by.map(key => matchLabels[key]).join('、')}</small> : null}
      {memory.citation ? <details><summary>引用：{memory.citation.memory_id} v{memory.citation.revision}</summary><p>任务 {memory.citation.task_id} / 运行 {memory.citation.run_id}{memory.citation.artifact_id ? ` / 产物 ${memory.citation.artifact_id}` : ''}</p><p>审核：{memory.citation.reviewed_by || '未提供审核者'}</p><small>来源摘要：{memory.citation.source_sha256}</small></details> : null}
      <div className="lumo-chat-remote-controls">{memory.state === 'candidate' ? <Button size="sm" disabled={busy || (memory.task_id === snapshot.task.id && snapshot.task.business_state !== 'DONE')} title="源任务验收通过且具备任务与空间发布权限后可发布" onClick={() => void mutate(`${base}/${encodeURIComponent(memory.id)}/publish`, { expected_revision: memory.revision }, '项目记忆已发布。', 'published')}>发布</Button> : memory.state === 'published' ? <Button size="sm" disabled={busy} onClick={() => { setWithdraw(memory); setReason('') }}>撤回</Button> : null}</div>
      {withdraw?.id === memory.id ? <form onSubmit={event => { event.preventDefault(); if (reason.trim()) void mutate(`${base}/${encodeURIComponent(memory.id)}/withdraw`, { expected_revision: memory.revision, reason: reason.trim() }, '项目记忆已撤回。', 'withdrawn') }}><Input className="lumo-native-content" aria-label="记忆撤回原因" placeholder="撤回原因" value={reason} maxLength={1000} required onChange={event => setReason(event.target.value)} /><div className="lumo-chat-remote-controls"><Button size="sm" type="submit" disabled={busy || !reason.trim()}>确认撤回</Button><Button size="sm" type="button" disabled={busy} onClick={() => setWithdraw(undefined)}>取消</Button></div></form> : null}
    </article>)}
    {previous.length || page.next_cursor ? <div className="lumo-chat-remote-controls"><Button size="sm" disabled={loading || !previous.length} onClick={() => { setCursor(previous.at(-1) ?? ''); setPrevious(value => value.slice(0, -1)) }}>上一页记忆</Button><Button size="sm" disabled={loading || !page.next_cursor} onClick={() => { setPrevious(value => [...value, cursor]); setCursor(page.next_cursor) }}>下一页记忆</Button></div> : null}
    {completed ? <><Button size="sm" disabled={busy} onClick={() => { setCandidateOpen(value => !value); if (!text) setText(snapshot.result?.summary ?? '') }}>从产出创建候选</Button>{candidateOpen ? <form aria-label="创建项目记忆候选" onSubmit={event => { event.preventDefault(); if (snapshot.run && (candidateReceipt || candidateValid)) void mutate(base, candidateReceipt ?? { task_id: snapshot.task.id, run_id: snapshot.run.id, ...(artifactId ? { artifact_id: artifactId } : {}), space_id: spaceId, title: title.trim(), text: text.trim() }, '候选已保存，验收与发布通过后才会成为共享记忆。', 'candidate') }}>
      {candidateReceipt ? <small role="status">上次候选提交尚待确认；重试将核对同一条记录。</small> : null}
      <label>来源<select aria-label="记忆来源产出" value={artifactId} disabled={candidateLocked} onChange={event => setArtifactId(event.target.value)}><option value="">本次运行结果</option>{snapshot.artifacts.map(artifact => <option key={artifact.id} value={artifact.id}>{artifact.name}</option>)}</select></label>
      <label>知识空间<select aria-label="记忆知识空间" value={spaceId} required disabled={candidateLocked} onChange={event => setSpaceId(event.target.value)}><option value="">选择空间</option>{spaces.map(space => <option key={space.spaceId} value={space.spaceId}>{space.name}</option>)}</select></label>{spacesError ? <p role="alert">{spacesError}</p> : null}
      <label>标题<Input className="lumo-native-content" aria-label="记忆候选标题" required maxLength={240} disabled={candidateLocked} value={title} onChange={event => setTitle(event.target.value)} /></label>
      <label>可复用内容<textarea aria-label="记忆候选内容" rows={3} required maxLength={16384} disabled={candidateLocked} aria-invalid={textBytes > 16384} value={text} onChange={event => setText(event.target.value)} /></label>
      {textBytes > 16384 ? <small role="alert">内容超过 16 KiB，请精简后再保存。</small> : null}
      <Button size="sm" type="submit" disabled={busy || (!candidateReceipt && !candidateValid)}>{candidateReceipt ? '核对候选提交' : '保存候选'}</Button>
    </form> : null}<small>候选经源任务验收为 DONE 后，具有任务发布授权和空间发布权限的成员可发布。</small>
    {snapshot.task.business_state !== 'DONE' && snapshot.run ? <RunReviewPanel<ExecutionTask> request={request} actor={{ realm: scope.realm, userId: scope.userId }} taskID={snapshot.task.id} projectID={projectId} run={{ ...snapshot.run, worker_id: snapshot.run.worker_id ?? snapshot.task.assignee_worker_id ?? '' }} workers={workers} workersError={workersError} onOpen={onOpenTask} /> : null}</> : null}
  </section>
}
