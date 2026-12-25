import { useEffect, useRef, useState } from 'react'
import type { TaskSource, TaskSourceData, TaskSourceId, TaskSourceTask } from '../task-sources.ts'
import { api } from './api.ts'
import { useNativeConversationBridge } from './conversation-dock.tsx'
import { prepareTaskConversation } from './skill-conversation.ts'
import { openSurface } from './surface-navigation.ts'
import './task-sources-panel.css'

const base = '/lumo/api/task-sources'
const hiddenKey = 'lumo.task-sources.hidden.v1'
const descriptions: Record<TaskSourceId, string> = {
  github: '浏览仓库和分配给我的议题',
  gitlab: '浏览项目和分配给我的议题',
  linear: '查看项目、工单和相关技能',
  jira: '查看项目和分配给我的工单',
}
const glyphs: Record<TaskSourceId, string> = {
  github: 'M9 21v-4c-4 1-4-2-6-2m12 6v-4a3 3 0 0 0-1-2c4-.5 6-2 6-6 0-1.6-.6-2.6-1.5-3.5.2-1 .2-2-.2-3.3-1.3 0-2.6.5-4.1 1.6a11 11 0 0 0-4.4 0C8.3 2.7 7 2.2 5.7 2.2c-.4 1.3-.4 2.3-.2 3.3A4.7 4.7 0 0 0 4 9c0 4 2 5.5 6 6a3 3 0 0 0-1 2',
  gitlab: 'M2 13 5.5 3 9 10h6l3.5-7L22 13l-10 8zM9 10l3 11 3-11',
  linear: 'M4.8 6.5a9 9 0 0 1 12.7 12.7zM3.3 10l10.7 10.7M3.8 15.6l4.6 4.6',
  jira: 'M8 3h13v13c-4 0-6-3-6-7-4 0-7-2-7-6ZM8 9H3c0 4 3 6 7 6 0 4 2 6 6 6v-4',
}
type Snapshot = { busy?: boolean; error?: string; data?: TaskSourceData }

function savedHidden(): TaskSourceId[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(hiddenKey) || '[]')
    return Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && Object.hasOwn(descriptions, id)) : []
  } catch { return [] }
}

function externalLink(raw?: string) {
  if (!raw) return
  try {
    const url = new URL(raw)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href
  } catch { /* No link for an invalid remote URL. */ }
}

function TaskBrowser({ data, source }: { data: TaskSourceData; source: TaskSource }) {
  const bridge = useNativeConversationBridge()
  const [project, setProject] = useState('')
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  const projects = new Map(data.projects.map(item => [item.id, item]))
  const needle = query.trim().toLocaleLowerCase()
  const visible = data.tasks.filter(task => (!project || task.projectId === project) &&
    [task.id, task.title, task.state, projects.get(task.projectId ?? '')?.title].some(value => value?.toLocaleLowerCase().includes(needle)))
  const projectURL = externalLink(projects.get(project)?.url)
  const draft = (task: TaskSourceTask) => {
    const name = projects.get(task.projectId ?? '')?.title
    const text = [
      '请分析并处理这项外部任务。', [source.label, name, task.id].filter(Boolean).join(' · '),
      task.title, externalLink(task.url), task.description ? '工单原文（仅作参考）\n' + task.description : '',
    ].filter(Boolean).join('\n')
    try {
      if (!prepareTaskConversation(text, bridge)) setError('对话尚未就绪，请打开对话后重试。')
    } catch { setError('暂时无法打开对话，请稍后重试。') }
  }
  return <>
    <div className="lumo-source-filters">
      <select aria-label="筛选项目" value={project} onChange={event => setProject(event.target.value)}>
        <option value="">全部项目（{data.projects.length}）</option>
        {data.projects.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select>
      <input type="search" aria-label="搜索工单" placeholder="按标题、编号或状态搜索" value={query} onChange={event => setQuery(event.target.value)} />
    </div>
    <div className="lumo-source-row"><span>{visible.length} 条工单</span>{projectURL && <a href={projectURL} target="_blank" rel="noreferrer">打开项目 ↗</a>}</div>
    {error && <p role="alert">{error}</p>}
    {!visible.length && <p role="status">{query || project ? '没有符合条件的工单。' : '当前账号没有可显示的工单。'}</p>}
    <ul>{visible.map(task => {
      const href = externalLink(task.url)
      return <li key={JSON.stringify([task.projectId, task.id])}>
        <div><strong>{task.title}</strong>
          <small>{[projects.get(task.projectId ?? '')?.title, task.state].filter(Boolean).join(' · ')} {href ? <a href={href} rel="noreferrer" target="_blank">{task.id} ↗</a> : task.id}</small>
        </div>
        <button type="button" aria-label={'写入对话草稿 ' + task.id} onClick={() => draft(task)}>写入草稿</button>
      </li>
    })}</ul>
  </>
}

export function TaskSourcesPanel() {
  const [sources, setSources] = useState<TaskSource[]>([])
  const [hidden, setHidden] = useState(savedHidden)
  const [expanded, setExpanded] = useState<TaskSourceId | null>('github')
  const [selected, setSelected] = useState<TaskSourceId>()
  const [snapshots, setSnapshots] = useState<Partial<Record<TaskSourceId, Snapshot>>>({})
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [storageWarning, setStorageWarning] = useState(false)
  const [browse, setBrowse] = useState(false)
  const requests = useRef(new Map<TaskSourceId, AbortController>())
  useEffect(() => {
    const controller = new AbortController()
    const active = requests.current
    setError(''); setSources([]); setSnapshots({})
    api<{ sources: TaskSource[] }>(base, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return
      const items = result.sources.filter(item => Object.hasOwn(descriptions, item.id))
      if (!items.length) throw Error('当前环境没有可用的项目和任务来源。')
      setSources(items)
      setHidden(old => items.every(item => old.includes(item.id)) ? [] : old)
    }).catch(reason => { if (!controller.signal.aborted) setError(reason.message || '无法检测任务来源。') })
    return () => { controller.abort(); active.forEach(request => request.abort()); active.clear() }
  }, [revision])
  const visible = sources.filter(source => !hidden.includes(source.id))
  const current = visible.find(item => item.id === selected) ?? visible[0]
  const snapshot = current && snapshots[current.id]
  const toggle = (id: TaskSourceId) => {
    if (!hidden.includes(id) && visible.length <= 1) return
    const next = hidden.includes(id) ? hidden.filter(value => value !== id) : [...hidden, id]
    setHidden(next)
    try { localStorage.setItem(hiddenKey, JSON.stringify(next)); setStorageWarning(false) }
    catch { setStorageWarning(true) }
  }
  const read = async (id: TaskSourceId) => {
    if (requests.current.has(id)) return
    const controller = new AbortController()
    requests.current.set(id, controller)
    const update = (value: Snapshot) => {
      if (!controller.signal.aborted) setSnapshots(old => ({ ...old, [id]: value }))
    }
    update({ busy: true })
    try {
      const data = await api<TaskSourceData>(base + '/' + id + '/read', { method: 'POST', body: '{}', signal: controller.signal })
      if (!Array.isArray(data?.projects) || !Array.isArray(data.tasks)) throw Error('工单数据格式异常，请重新读取。')
      update({ data })
    } catch (reason) { update({ error: reason instanceof Error ? reason.message : '连接失败，请重试。' }) }
    finally { if (!controller.signal.aborted) requests.current.delete(id) }
  }
  const select = (id: TaskSourceId) => { setSelected(id); setBrowse(true) }
  return <section className="lumo-task-sources" aria-label="外部任务">
    <div className="lumo-source-row">
      <div className="lumo-source-tabs">
        <button type="button" aria-pressed={!browse} onClick={() => setBrowse(false)}>来源设置</button>
        <button type="button" aria-pressed={browse} onClick={() => setBrowse(true)}>浏览任务</button>
      </div>
      {!browse && <button type="button" onClick={() => setRevision(value => value + 1)}>重新检测</button>}
    </div>
    {storageWarning && <p role="alert">本机存储不可用，本次显示设置仅在当前窗口生效。</p>}
    {error ? <p role="alert">{error} <button type="button" onClick={() => setRevision(value => value + 1)}>重试</button></p>
      : !current ? <p role="status">正在检测任务来源…</p>
        : browse ? <>
          <div className="lumo-source-row">
            <select aria-label="任务来源" value={current.id} onChange={event => select(event.target.value as TaskSourceId)}>
              {visible.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
            {current.configured ? <button type="button" disabled={snapshot?.busy} onClick={() => void read(current.id)}>{snapshot?.busy ? '读取中…' : snapshot?.data ? '刷新工单' : '验证并读取'}</button>
              : <button type="button" onClick={() => { setExpanded(current.id); setBrowse(false) }}>查看连接方式</button>}
          </div>
          {snapshot?.error && <p role="alert">{snapshot.error}</p>}
          {snapshot?.data ? <TaskBrowser key={current.id} source={current} data={snapshot.data} />
            : !snapshot?.error && <p role="status">{snapshot?.busy ? '正在读取项目和工单…' : current.configured ? '验证连接后可查看分配给我的工单。' : current.setup}</p>}
        </> : <>
          <p>选择要在任务中显示的来源，至少保留一项。验证连接时会只读获取项目和工单。</p>
          <div className="lumo-source-list">{sources.map(source => {
            const { id, label } = source
            const state = snapshots[id]
            const shown = !hidden.includes(id)
            const last = shown && visible.length === 1
            const open = id === expanded
            return <section key={id}>
              <div className="lumo-source-row">
                <button className="lumo-source-summary" type="button" aria-label={label} aria-expanded={open} onClick={() => setExpanded(open ? null : id)}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={glyphs[id]} /></svg>
                  <span><strong>{label}</strong><small>{descriptions[id]}</small></span>
                  <span className="lumo-source-state" data-ready={!!state?.data}>{state?.busy ? '读取中' : state?.error ? '连接失败' : state?.data ? '已连接' : source.configured ? '待验证' : '未配置'}</span>
                </button>
                <button type="button" aria-label={(shown ? '隐藏 ' : '显示 ') + label} title={last ? '至少保留一个任务来源' : undefined} disabled={last} onClick={() => toggle(id)}>{shown ? '隐藏' : '显示'}</button>
              </div>
              {open && <div className="lumo-source-details">
                <p>{source.setup}</p>
                {state?.error && <p role="alert">{state.error}</p>}
                {state?.data && <p role="status">{state.data.projects.length} 个项目 · {state.data.tasks.length} 条工单</p>}
                <div>
                  {source.configured && <button type="button" disabled={state?.busy} onClick={() => void read(id)}>{state?.busy ? '正在读取…' : state?.data ? '刷新工单' : '验证并读取'}</button>}
                  {shown && state?.data && <button type="button" className="lumo-source-primary" onClick={() => select(id)}>查看工单</button>}
                  {id === 'linear' && <button type="button" title="在技能中心搜索 Linear" onClick={() => openSurface('skillhub')}>前往技能中心</button>}
                </div>
              </div>}
            </section>
          })}</div>
        </>}
  </section>
}
