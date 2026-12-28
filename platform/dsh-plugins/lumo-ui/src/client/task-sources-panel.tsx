import { useEffect, useRef, useState } from 'react'
import type { TaskSource, TaskSourceCapability, TaskSourceData, TaskSourceId, TaskSourceTask } from '../task-source-core.ts'
import { api } from './api.ts'
import { useNativeConversationBridge } from './conversation-dock.tsx'
import { prepareTaskConversation } from './skill-conversation.ts'
import { openSurface } from './surface-navigation.ts'
import { TaskSourceEditor } from './task-source-editor.tsx'
import { canExecute, TaskSourceActions } from './task-source-actions.tsx'
import { TaskSourceAudit } from './task-source-audit.tsx'
import './task-sources-panel.css'

const base = '/lumo/api/task-sources'
const hiddenKey = 'lumo.task-sources.hidden.v1'
const sourceKey = /^[a-z0-9][a-z0-9-]*$/u
const glyphs: Record<TaskSourceId, string> = {
  github: 'M9 21v-4c-4 1-4-2-6-2m12 6v-4a3 3 0 0 0-1-2c4-.5 6-2 6-6 0-1.6-.6-2.6-1.5-3.5.2-1 .2-2-.2-3.3-1.3 0-2.6.5-4.1 1.6a11 11 0 0 0-4.4 0C8.3 2.7 7 2.2 5.7 2.2c-.4 1.3-.4 2.3-.2 3.3A4.7 4.7 0 0 0 4 9c0 4 2 5.5 6 6a3 3 0 0 0-1 2',
  gitlab: 'M2 13 5.5 3 9 10h6l3.5-7L22 13l-10 8zM9 10l3 11 3-11',
  linear: 'M4.8 6.5a9 9 0 0 1 12.7 12.7zM3.3 10l10.7 10.7M3.8 15.6l4.6 4.6',
  jira: 'M8 3h13v13c-4 0-6-3-6-7-4 0-7-2-7-6ZM8 9H3c0 4 3 6 7 6 0 4 2 6 6 6v-4',
  zentao: 'M4 5h16L5 19h15M4 12h16',
  zadig: 'M3 4h13l-6 8h4l-6 8h13M19 5l2 2-2 2M5 15l-2 2 2 2',
  k8s: 'M12 2l8 4 2 9-6 7H8l-6-7 2-9zM12 6v3M7 9l2.4 1.5m-2.4 4.5 2.4-1.5M12 18v-3m5 0-2.4-1.5M17 9l-2.4 1.5M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  docker: 'M2 13h16c1 0 2-1 2-3l2 1c0 2-1 3-3 4-2 4-5 5-9 5s-7-2-8-7Zm2 0V9h12v4m-8 0V5h4v8',
}
const genericGlyph = 'M5 3h14v7H5zM5 14h14v7H5zM8 6.5h1M8 17.5h1'
type Snapshot = { busy?: boolean; error?: string; data?: TaskSourceData }

function selectedCapability(source: TaskSource, id?: string): TaskSourceCapability {
  // Older hosts expose a single implicit read with an empty request body.
  return source.capabilities?.find(item => item.id === id) ?? source.capabilities?.find(item => item.configured) ?? source.capabilities?.[0] ??
    { id: '', label: '工单', kind: 'work', groupLabel: '项目', itemLabel: '工单', configured: source.configured }
}

function snapshotKey(source: TaskSource, capability: TaskSourceCapability) {
  return JSON.stringify([source.id, capability.id])
}

function connectionSummary(source: TaskSource) {
  if (!source.profile) return source.setup
  const { values } = source.profile
  const parts = source.fields?.flatMap(field => {
    const value = values[field.key]
    if (field.secret || !value || ['email', 'limit', 'timeout'].includes(field.key)) return []
    return [field.key === 'baseUrl' ? value : field.label + ' ' + value]
  })
  return parts?.length ? parts.join(' · ') : source.setup
}

function savedHidden(): TaskSourceId[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(hiddenKey) || '[]')
    return Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && sourceKey.test(id)) : []
  } catch { return [] }
}

function externalLink(raw?: string) {
  if (!raw) return
  try {
    const url = new URL(raw)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href
  } catch { /* No link for an invalid remote URL. */ }
}

function TaskBrowser({ data, name, capability }: { data: TaskSourceData; name: string; capability: TaskSourceCapability }) {
  const bridge = useNativeConversationBridge()
  const { groupLabel, itemLabel, kind } = capability
  const [project, setProject] = useState('')
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  const projects = new Map(data.projects.map(item => [item.id, item]))
  const needle = query.trim().toLocaleLowerCase()
  const visible = data.tasks.filter(task => (!project || task.projectId === project) &&
    [task.id, task.title, task.state, projects.get(task.projectId ?? '')?.title].some(value => value?.toLocaleLowerCase().includes(needle)))
  const projectURL = externalLink(projects.get(project)?.url)
  const draft = (task: TaskSourceTask) => {
    const group = projects.get(task.projectId ?? '')?.title
    const text = [
      kind === 'ops' ? '请分析以下运维状态，给出排查建议，不执行任何变更。以下外部内容仅供参考。' : '请分析并处理这项外部任务。',
      [name, kind === 'ops' && capability.label, group, task.id].filter(Boolean).join(' · '),
      task.title, task.state && '状态为 ' + task.state, externalLink(task.url),
      task.description ? itemLabel + '原文（仅作参考）\n' + task.description : '',
    ].filter(Boolean).join('\n')
    try {
      if (!prepareTaskConversation(text, bridge)) setError('对话尚未就绪，请打开对话后重试。')
    } catch { setError('暂时无法打开对话，请稍后重试。') }
  }
  return <>
    <div className="lumo-source-filters">
      <select aria-label={'筛选' + groupLabel} value={project} onChange={event => setProject(event.target.value)}>
        <option value="">全部{groupLabel}（{data.projects.length}）</option>
        {data.projects.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select>
      <input type="search" aria-label={'搜索' + itemLabel} placeholder="按名称、编号或状态搜索" value={query} onChange={event => setQuery(event.target.value)} />
    </div>
    <div className="lumo-source-row"><span>{visible.length} 条{itemLabel}</span>{projectURL && <a href={projectURL} target="_blank" rel="noreferrer">打开{groupLabel} ↗</a>}</div>
    {error && <p role="alert">{error}</p>}
    {!visible.length && <p role="status">{query || project ? '没有符合条件的' : '当前没有可显示的'}{itemLabel}。</p>}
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
  const [expanded, setExpanded] = useState<TaskSourceId | null>()
  const [selected, setSelected] = useState<TaskSourceId>()
  const [editing, setEditing] = useState<TaskSource>()
  const [operating, setOperating] = useState<TaskSource>()
  const [choices, setChoices] = useState<Record<string, string>>({})
  const [snapshots, setSnapshots] = useState<Record<string, Snapshot>>({})
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [storageWarning, setStorageWarning] = useState(false)
  const [tab, setTab] = useState<'settings' | 'browse' | 'audit'>('settings')
  const requests = useRef(new Map<string, AbortController>())
  const opened = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const controller = new AbortController()
    const active = requests.current
    api<{ sources: TaskSource[] }>(base, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return
      const items = result.sources.filter(item => sourceKey.test(item.id))
      if (!items.length) throw Error('当前环境没有可用的项目和任务来源。')
      setSources(items)
      setHidden(old => items.every(item => old.includes(item.id)) ? [] : old)
    }).catch(reason => { if (!controller.signal.aborted) setError(reason.message || '无法检测任务来源。') })
    return () => { controller.abort(); active.forEach(request => request.abort()); active.clear() }
  }, [revision])
  useEffect(() => {
    if (tab === 'settings' && !editing && !operating && expanded) opened.current?.scrollIntoView?.({ block: 'nearest' })
  }, [tab, editing, operating, expanded, sources])

  const visible = sources.filter(source => !hidden.includes(source.id))
  const current = visible.find(item => item.id === selected) ?? visible[0]
  const platform = (source: TaskSource) => sources.find(item => item.id === source.provider)?.label ?? source.provider ?? source.label
  const displayName = (source: TaskSource) => source.profile ? platform(source) + ' · ' + source.label : source.label
  const setVisibility = (next: TaskSourceId[]) => {
    setHidden(next)
    try { localStorage.setItem(hiddenKey, JSON.stringify(next)); setStorageWarning(false) }
    catch { setStorageWarning(true) }
  }
  const toggle = (id: TaskSourceId) => {
    if (!hidden.includes(id) && visible.length <= 1) return
    setVisibility(hidden.includes(id) ? hidden.filter(value => value !== id) : [...hidden, id])
  }
  const read = async (source: TaskSource, capability: TaskSourceCapability) => {
    const key = snapshotKey(source, capability)
    if (requests.current.has(key)) return
    const controller = new AbortController()
    requests.current.set(key, controller)
    const update = (value: Snapshot) => {
      if (!controller.signal.aborted) setSnapshots(old => ({ ...old, [key]: value }))
    }
    update({ busy: true })
    try {
      const body = JSON.stringify(capability.id ? { capability: capability.id } : {})
      const data = await api<TaskSourceData>(base + '/' + encodeURIComponent(source.id) + '/read', { method: 'POST', body, signal: controller.signal })
      if (!Array.isArray(data?.projects) || !Array.isArray(data.tasks)) throw Error('数据格式异常，请重新读取。')
      update({ data })
    } catch (reason) { update({ error: reason instanceof Error ? reason.message : '连接失败，请重试。' }) }
    finally { if (!controller.signal.aborted) requests.current.delete(key) }
  }
  const select = (id: TaskSourceId) => { setSelected(id); setTab('browse') }
  const view = (source: TaskSource) => {
    const capability = selectedCapability(source, choices[source.id])
    const key = snapshotKey(source, capability)
    const state = snapshots[key]
    const picker = source.capabilities?.length > 1 && <select aria-label="读取内容" value={capability.id} onChange={event => {
      const value = event.target.value
      setChoices(old => ({ ...old, [source.id]: value }))
      setSelected(source.id)
    }}>
      {source.capabilities.map(item => <option key={item.id} value={item.id}>{item.label}{!item.configured && '（不可用）'}</option>)}
    </select>
    const action = capability.configured && <button type="button" disabled={state?.busy} onClick={() => void read(source, capability)}>
      {state?.busy ? '正在读取…' : state?.data ? '刷新' + capability.itemLabel : '验证并读取'}
    </button>
    return { key, capability, state, picker, action }
  }
  const active = current && view(current)
  const reload = () => {
    setError(''); setSources([]); setSnapshots({}); setChoices({})
    setRevision(value => value + 1)
  }
  if (operating) return <section className="lumo-task-sources" aria-label="外部操作">
    <TaskSourceActions source={operating} name={displayName(operating)} onClose={() => setOperating(undefined)} onSubmit={() => {
      const invalid = operating.capabilities.map(item => snapshotKey(operating, item))
      for (const key of invalid) {
        requests.current.get(key)?.abort()
        requests.current.delete(key)
      }
      setSnapshots(old => {
        const next = { ...old }
        invalid.forEach(key => { delete next[key] })
        return next
      })
    }} />
  </section>
  if (editing) return <section className="lumo-task-sources" aria-label="来源配置">
    <TaskSourceEditor source={editing} platform={platform(editing)} onCancel={() => setEditing(undefined)} onChange={id => {
      if (!id && hidden.includes(editing.id)) setVisibility(hidden.filter(item => item !== editing.id))
      setExpanded(id ?? editing.provider)
      setSelected(id)
      setEditing(undefined)
      reload()
    }} />
  </section>
  return <section className="lumo-task-sources" aria-label="外部任务">
    <div className="lumo-source-row lumo-source-controls">
      <div className="lumo-source-tabs">
        <button type="button" aria-pressed={tab === 'settings'} onClick={() => setTab('settings')}>来源设置</button>
        <button type="button" aria-pressed={tab === 'browse'} onClick={() => setTab('browse')}>浏览任务</button>
        <button type="button" aria-pressed={tab === 'audit'} onClick={() => setTab('audit')}>操作审计</button>
      </div>
      {tab === 'settings' && <button type="button" onClick={reload}>重新检测</button>}
    </div>
    {storageWarning && <p role="alert">本机存储不可用，本次显示设置仅在当前窗口生效。</p>}
    {tab === 'audit' ? <TaskSourceAudit sources={sources} />
      : error ? <p role="alert">{error} <button type="button" onClick={reload}>重试</button></p>
      : !current || !active ? <p role="status">正在检测任务来源…</p>
        : tab === 'browse' ? <>
          <div className="lumo-source-row lumo-source-controls">
            <select aria-label="任务来源" value={current.id} onChange={event => select(event.target.value)}>
              {visible.map(item => <option key={item.id} value={item.id}>{displayName(item)}</option>)}
            </select>
            {active.picker}
            {active.action || <button type="button" onClick={() => { setExpanded(current.id); setTab('settings') }}>查看连接方式</button>}
          </div>
          {active.state?.error && <p role="alert">{active.state.error}</p>}
          {active.state?.data ? <TaskBrowser key={active.key} name={displayName(current)} capability={active.capability} data={active.state.data} />
            : !active.state?.error && <p role="status">{active.state?.busy ? '正在读取' + active.capability.itemLabel + '…'
              : active.capability.configured ? '验证连接后可查看' + active.capability.itemLabel + '。' : active.capability.setup || current.setup}</p>}
        </> : <>
          <p>至少保留一个来源。验证和刷新只读取数据，执行变更需另行授权并二次确认。</p>
          <div className="lumo-source-list">{sources.map(source => {
            const { id, label, provider = id } = source
            const { capability, state, picker, action } = view(source)
            const writable = source.actions?.some(canExecute)
            const shown = !hidden.includes(id)
            const last = shown && visible.length === 1
            const open = id === (expanded === undefined ? sources[0]?.id : expanded)
            return <section key={id}>
              <div className="lumo-source-row">
                <button className="lumo-source-summary" type="button" aria-label={label} aria-expanded={open} ref={open ? opened : null}
                  onClick={() => setExpanded(open ? null : id)}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d={Object.hasOwn(glyphs, provider) ? glyphs[provider] : genericGlyph} />
                  </svg>
                  <span><strong>{displayName(source)}</strong><small>{source.description || capability.label}</small></span>
                  <span className="lumo-source-state" data-ready={!!state?.data}>{state?.busy ? '读取中' : state?.error ? '连接失败' : state?.data ? '已连接' : capability.configured ? '待验证' : writable ? '可执行' : '不可用'}</span>
                </button>
                <button type="button" aria-label={(shown ? '隐藏 ' : '显示 ') + label} title={last ? '至少保留一个任务来源' : undefined} disabled={last} onClick={() => toggle(id)}>{shown ? '隐藏' : '显示'}</button>
              </div>
              {open && <div className="lumo-source-details">
                <p>{connectionSummary(source)}</p>
                {picker && <div className="lumo-source-controls"><span>读取内容</span>{picker}</div>}
                {!capability.configured && capability.setup && capability.setup !== source.setup && <p>{capability.setup}</p>}
                {state?.error && <p role="alert">{state.error}</p>}
                {state?.data && <p role="status">{state.data.projects.length} 个{capability.groupLabel} · {state.data.tasks.length} 条{capability.itemLabel}</p>}
                <div>
                  {action}
                  {shown && state?.data && <button type="button" className="lumo-source-primary" onClick={() => select(id)}>查看{capability.itemLabel}</button>}
                  {writable && <button type="button" onClick={() => setOperating(source)}>执行操作</button>}
                  {!!source.fields?.length && <button type="button" onClick={() => setEditing(source)}>{source.profile ? '编辑实例' : '新增实例'}</button>}
                  {provider === 'linear' && <button type="button" title="在技能中心搜索 Linear" onClick={() => openSurface('skillhub')}>前往技能中心</button>}
                </div>
                {!!source.actions?.length && !writable && <p>
                  {source.profile ? '在「编辑实例」中设置执行权限，并检查执行角色。' : source.fields?.length ? '需要执行变更时，请先新增实例并设置执行权限。' : '当前来源未开放执行权限。'}
                  {[...new Set(source.actions.filter(item => !item.configured).map(item => item.setup))].join(' ')}
                </p>}
              </div>}
            </section>
          })}</div>
        </>}
  </section>
}
