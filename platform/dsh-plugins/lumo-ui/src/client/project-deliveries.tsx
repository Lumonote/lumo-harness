import { useEffect, useState } from 'react'
import { executionID, type RemoteRequest } from './chat-remote-api.ts'
import { FileTypeIcon, NextIcon, RefreshIcon } from './chat-icons.tsx'
import { fileLabel, validDeliveryFile, type DeliveryItem } from './delivery-report.ts'
import { accepted, planURL, type Actor } from './project-plan.ts'

interface Group {
  id: string
  title: string
  revision: number
  titles: Record<string, string>
  limited: boolean
  items: DeliveryItem[]
}

interface Inventory {
  user: string
  realm: string
  project: string
  plans: Group[]
  offset: number
  limit: number
  more: boolean
}

interface Props {
  request: RemoteRequest
  actor: Actor
  project: string
  open(plan: string, node: string): void
}

export async function projectInventory({ request, project, actor }: Omit<Props, 'open'>, offset: number, signal: AbortSignal) {
  const page = await request<Inventory>(`${planURL(project)}?offset=${offset}&delivery=page`, { signal, cache: 'no-store' })
  const seen = new Set<string>()
  if (page.project !== project || page.realm !== actor.realm || page.user !== actor.userId || page.offset !== offset
    || page.limit !== 4 || typeof page.more !== 'boolean' || !Array.isArray(page.plans) || page.plans.length > page.limit
    || (page.more && page.plans.length !== page.limit) || new Set(page.plans.map(p => p.id)).size !== page.plans.length) {
    throw Error('当前项目或账号已变化。')
  }
  for (const p of page.plans) {
    if (!executionID(p.id) || typeof p.title !== 'string' || !Number.isSafeInteger(p.revision) || p.revision < 1
      || !p.titles || typeof p.limited !== 'boolean' || !Array.isArray(p.items)
      || p.items.length !== Object.keys(p.titles).length || new Set(p.items.map(t => t.node)).size !== p.items.length) throw Error('成果目录无效。')
    for (const item of p.items) {
      if (!executionID(item.task) || seen.has(item.task) || !executionID(item.run) || !executionID(item.node)
        || !Object.hasOwn(p.titles, item.node) || typeof p.titles[item.node] !== 'string'
        || typeof item.worker !== 'string' || typeof item.state !== 'string' || typeof item.business !== 'string'
        || !Array.isArray(item.files) || !item.files.every(validDeliveryFile) || !Number.isSafeInteger(item.entries) || item.entries < 0) {
        throw Error('成果与当前计划不符。')
      }
      seen.add(item.task)
    }
  }
  return page
}

function fileCategory(name: string) {
  if (/\.(pptx?|key|odp)$/iu.test(name)) return '演示'
  if (/\.(png|jpe?g|webp|gif|svg|bmp|tiff?|heic)$/iu.test(name)) return '图片'
  if (/\.(docx?|pdf|md|txt|rtf|odt|xlsx?|csv|ods)$/iu.test(name)) return '文档表格'
  if (/\.(m?[jt]sx?|go|rs|py|java|sql|html|css|swift|c|cpp|h|sh|vue|svelte|kt)$/iu.test(name)) return '代码'
  return '其他'
}

export function ProjectDeliveries(props: Props) {
  const { request, actor, project, open } = props
  const [offset, move] = useState(0)
  const [epoch, refresh] = useState(0)
  const [query, setQuery] = useState('')
  const [category, select] = useState('全部类型')
  const [onlyDone, toggle] = useState(false)
  const [page, setPage] = useState<Inventory>()
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller
    setPage(undefined)
    setError('')
    // Intentionally user-operated. Do not scan every page or persist results.
    void projectInventory({ request, actor, project }, offset, signal).then(value => {
      if (!signal.aborted) setPage(value)
    }).catch(() => {
      if (!signal.aborted) setError('读取失败或权限已变化，请重新核对项目成果。')
    })
    const expire = () => {
      controller.abort()
      setPage(undefined)
      setError('当前目录已隐藏，请重新核对项目成果。')
    }
    const hidden = () => { if (document.hidden) expire() }
    const timer = window.setTimeout(expire, 60000)
    document.addEventListener('visibilitychange', hidden)
    window.addEventListener('offline', expire)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', hidden)
      window.removeEventListener('offline', expire)
    }
  }, [request, actor.realm, actor.userId, project, offset, epoch])
  const rows = page?.plans.flatMap(p => p.items.flatMap(item => {
    const found = item.files.map(file => ({
      name: fileLabel(file), digest: file.sha256, category: file.source === 'repository' ? '代码' : fileCategory(file.name),
    }))
    if (item.entries) found.push({ name: `文本成果 · ${item.entries} 个文本块`, digest: item.manifest ?? '', category: '文本' })
    return found.map(file => ({ ...file, item, plan: p, title: p.titles[item.node]! }))
  })) ?? []
  const term = query.trim().toLowerCase()
  const results = rows.filter(r => (!onlyDone || accepted(r.item)) && (category === '全部类型' || r.category === category)
    && [r.name, r.title, r.plan.title, r.item.worker, r.digest].some(v => v.toLowerCase().includes(term)))
  const current = (page?.offset ?? offset) / 4 + 1
  const [shown, show] = useState(40)
  const fetch = (at: number) => { setPage(undefined); setError(''); move(at); show(40); refresh(n => n + 1) }
  return <section className="pm-work pm-dlv-inventory" aria-label="跨计划成果目录">
    <div className="pm-line pm-dlv-header">
      <div><strong>项目成果</strong><small>第 {current} 页 · 每页最多 4 份计划，仅检索本页可见成果。</small></div>
      <button type="button" onClick={() => fetch(offset)}><RefreshIcon/>重新核对</button>
    </div>
    {error ? <p role="alert">{error}</p> : !page ? <small role="status">读取成果目录…</small> : <>
      <div className="pm-dlv-controls">
        <label>查找本页成果<input type="search" placeholder="文件、计划、任务、执行者或摘要" value={query} onChange={e => { setQuery(e.target.value); show(40) }}/></label>
        <label>类型<select value={category} onChange={e => { select(e.target.value); show(40) }}>
          {['全部类型', '代码', '文档表格', '演示', '图片', '文本', '其他'].map(name => <option key={name}>{name}</option>)}
        </select></label>
        <label className="pm-consent"><input type="checkbox" checked={onlyDone} onChange={e => { toggle(e.target.checked); show(40) }}/>仅已验收</label>
      </div>
      <div className="pm-line">
        <small>{page.plans.length} 份计划 · 匹配 {results.length} / {rows.length} 项</small>
        <div className="pm-actions">
          {offset > 0 ? <button type="button" onClick={() => fetch(offset - page.limit)}>上一页成果</button> : null}
          {page.more ? <button type="button" onClick={() => fetch(offset + page.limit)}>下一页成果</button> : null}
        </div>
      </div>
      {page.plans.some(p => p.limited) ? <small>受限任务未列出</small> : null}
      {page.plans.some(p => p.items.some(i => i.truncated)) ? <small>部分任务仅列前 32 个附件</small> : null}
      {!results.length ? <small className="pm-dlv-empty" role="status">本页没有匹配的可见成果</small> : null}
      {results.length ? <div className="pm-dlv-list">{results.slice(0, shown).map(({ item, name, plan, title, digest, category }, i) =>
        <button type="button" className="pm-dlv-file" key={i} onClick={() => open(plan.id, item.node)}>
          <FileTypeIcon path={name} size={24}/>
          <span><b>{name}</b><small>{category} · {plan.title} · v{plan.revision} · {title}</small></span>
          <span className="pm-dlv-tag" data-complete={accepted(item)}>{accepted(item) ? '已验收' : '未验收'}</span>
          <span>{item.worker}<small><code title={digest}>{digest.slice(0, 12)}</code></small></span><NextIcon />
        </button>)}</div> : null}
      {results.length > shown ? <button type="button" onClick={() => show(n => n + 40)}>显示更多成果</button> : null}
    </>}
  </section>
}
