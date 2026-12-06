import { useEffect, useState } from 'react'
import './creative-context.css'
import { api } from './api.ts'
import { useConversationHost } from './conversation-host.ts'
import { activeCreativeSession, type CreativeMaterials, type CreativeTarget } from './creative-handoff.ts'
import { selectCurrentProject, useCurrentProjectId } from './project-selection.ts'
import { PROJECTS_CHANGED_EVENT } from './operations-navigation.ts'
import type { Overview } from './surface-types.ts'

export function useCreativeContext() {
  const projectId = useCurrentProjectId(), host = useConversationHost()
  const [, updateNative] = useState(0)
  useEffect(() => {
    if (!host) return
    const change = () => updateNative(value => value + 1)
    const listeners = [host.sessions.list.subscribe?.(change), host.workspaces.list?.subscribe?.(change)]
    return () => listeners.forEach(dispose => dispose?.())
  }, [host])
  const native = { host, projects: host?.workspaces.list?.getSnapshot().items ?? [] }
  const [overview, setOverview] = useState<Overview | null>(null), [error, setError] = useState('')
  const [workspaceId, setWorkspaceId] = useState(''), [outputDirectory, setOutputDirectory] = useState('outputs')
  useEffect(() => {
    let active = true, generation = 0
    const load = () => { const epoch = ++generation; void api<Overview>('/lumo/api/overview').then(data => {
      if (!active || epoch !== generation) return
      if (!Array.isArray(data.projects)) throw new Error('项目目录响应无效')
      setOverview(data); setError('')
    }).catch(reason => { if (active && epoch === generation) { setOverview(null); setError(reason instanceof Error ? reason.message : String(reason)) } }) }
    load(); window.addEventListener(PROJECTS_CHANGED_EVENT, load)
    return () => { active = false; generation++; window.removeEventListener(PROJECTS_CHANGED_EVENT, load) }
  }, [])
  const projects = (overview?.projects ?? []).filter(row => row.id && row.status !== 'archived')
  const selectedProject = projects.find(row => row.id === projectId)
  const session = native.host ? activeCreativeSession(native.host) : undefined
  const workspace = workspaceId ? native.projects.find(row => row.workspaceId === workspaceId) : native.projects.find(row => row.path === session?.cwd)
  const workspacePath = workspace?.path ?? (!workspaceId ? session?.cwd ?? '' : '')
  const target: CreativeTarget = { ...(selectedProject ? { project: { id: selectedProject.id!, name: selectedProject.name ?? selectedProject.id! } } : {}), ...(workspace ? { workspaceId: workspace.workspaceId } : {}), workspacePath, ...(session?.cwd === workspacePath ? { sessionId: session.id } : {}), outputDirectory }
  const ready = !!workspacePath && !!overview && (overview.deployment.mode === 'local' || !!selectedProject)
  return { target, projects, native, ready, error, loading: !overview && !error, workspaceId: workspace?.workspaceId ?? '', setWorkspaceId, setOutputDirectory }
}
export function CreativeContextFields({ context, materials, onRemove }: { context: ReturnType<typeof useCreativeContext>; materials?: CreativeMaterials | undefined; onRemove?(index: number): void }) {
  const { target } = context
  return <section className="lumo-cluster-panel" aria-label="创作范围与保存位置">
    <div className="lumo-section-title"><b>创作范围与保存位置</b></div>
    <label>当前项目<select aria-label="创作项目" value={target.project?.id ?? ''} onChange={event => selectCurrentProject(event.target.value)}><option value="">本地工作区 / 选择项目</option>{context.projects.map(project => <option key={project.id} value={project.id}>{project.name ?? project.id}</option>)}</select></label>
    <label>工作区<select aria-label="创作工作区" value={context.workspaceId} onChange={event => context.setWorkspaceId(event.target.value)}><option value="">当前会话工作区</option>{context.native.projects.map(workspace => <option key={workspace.workspaceId} value={workspace.workspaceId}>{workspace.title ?? workspace.path}</option>)}</select></label>
    <label>成果目录<input aria-label="创作成果目录" value={target.outputDirectory} maxLength={240} placeholder="outputs" onChange={event => context.setOutputDirectory(event.target.value)} /></label>
    <p>保存位置：{target.workspacePath ? `${(target.workspacePath.endsWith('/') ? target.workspacePath.slice(0, -1) : target.workspacePath)}/${target.outputDirectory}/` : '请先在对话目录选择工作区'}。{target.sessionId ? '将在当前会话中生成，可继续修改和核对成果。' : '将为所选工作区创建会话。'}</p>
    {context.error ? <p role="alert">项目目录读取失败：{context.error}</p> : context.loading ? <p role="status">正在读取当前项目…</p> : null}
    {materials?.sources.length ? <><b>已选资料 · {materials.sources.length} 份</b><ul>{materials.sources.map((source, index) => <li key={`${source.docId}:${index}`}>{source.title} · v{source.sourceVersion} · {source.excerpt ? '检索片段' : '全文'}{onRemove ? <button type="button" className="lumo-quiet" aria-label={`移除创作资料 ${source.title}`} onClick={() => onRemove(index)}>移除</button> : null}</li>)}</ul><p>发送时重新核对版本与访问权限，引用清单随创作任务保存。</p></> : <p>资料范围：用户描述及经允许读取的工作区文件。</p>}
  </section>
}
