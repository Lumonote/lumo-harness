import { prepareSkillConversation } from './skill-conversation.ts'
import { api, optionalApi, type OptionalApiResult } from './api.ts'
import { openSurface } from './surface-navigation.ts'
import { Glyph, BusyButton, ConfirmButton, Empty, Notice, WorkspaceHero } from './surface-shell.tsx'
import { SkillHubLifecyclePanel } from './skillhub-lifecycle-panel.tsx'
import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { type AgentPreset, AgentOutputProfileField, TEXT_OUTPUT_PROFILE, agentOutputProfileError, agentOutputProfileLabel, useClusterCapabilities } from './cluster-panels.tsx'
import { useNativeConversationBridge } from './conversation-dock.tsx'

interface SkillHubSkill { id: string; name: string; tag: string; description: string; rating: number; downloads: number; source: string; verified: boolean; command: string; apiKey: boolean; icon?: string; publisher?: string; tags?: string[]; homepage?: string }
interface SkillHubPack { id: string; name: string; role: string; category: string; description: string; skills: number; source: string; command?: string; icon?: string }
interface SkillHubPlugin { id: string; name: string; category: string; description: string; stars: number; forks: number; source: string; installable: boolean; repo: string; icon?: string; homepage?: string }
interface SkillHubInstalls { skills: string[]; packs: string[]; plugins: string[]; commands?: Record<string, string[]> }
interface SkillHubCatalog { source: 'skillhub' | 'cache' | 'seed'; generatedAt: string; counts: { skills: number; packs: number; plugins: number }; categories?: { skills: string[]; packs: string[]; plugins: string[] }; skills: SkillHubSkill[]; packs: SkillHubPack[]; plugins: SkillHubPlugin[]; installed: SkillHubInstalls; notice?: string; canInstall?: boolean }
interface SkillHubSearchResult { kind: SkillHubKind; q: string; category: string; source: 'skillhub' | 'cache' | 'seed'; total: number; page: number; pageSize: number; skills: SkillHubSkill[]; packs: SkillHubPack[]; plugins: SkillHubPlugin[] }
type SkillHubTab = '专家' | '技能'
type SkillHubKind = 'skill' | 'pack' | 'plugin'

const SKILLHUB_TABS: SkillHubTab[] = ['专家', '技能']
const SKILLHUB_KIND: Record<SkillHubTab, SkillHubKind> = { '专家': 'pack', '技能': 'skill' }
/** 与 SkillHub 官网一致的分页大小：服务端单页上限 100，24 一页在 4 列网格里是 6 行。 */
const SKILLHUB_PAGE_SIZE = 24

const skillhubTabMeta: Record<SkillHubTab, { label: string; meta: string; empty: string; placeholder: string }> = {
  '专家': { label: '专家', meta: '带角色与技能组合的协作伙伴', empty: '没有匹配的专家。', placeholder: '搜索专家名称、职责或场景…' },
  '技能': { label: '技能', meta: '可安装的单项能力', empty: 'SkillHub 没有匹配的技能。', placeholder: '搜索技能，例如「文档」「爬虫」「PPT」…' },
}

const skillhubTagAccent: Record<string, string> = {
  '办公效率': 'blue', '内容创作': 'orange', '开发编程': 'violet', '数据分析': 'cyan', '设计多媒体': 'orange', 'AI Agent': 'mint', '知识管理': 'green', '生活服务': 'orange', 'Pay Skill': 'cyan',
  '科技': 'violet', '医疗': 'green', '人力资源': 'blue', '金融': 'cyan', '法律': 'blue', '媒体': 'orange', '玄学': 'violet', '内容': 'orange',
  '模型推理': 'violet', '客户端': 'blue', '工作流': 'mint', '记忆': 'green', '联网工具': 'cyan', '安全管理': 'orange', '趣味换装': 'orange',
}

function metricValue(value: number): string {
  if (value >= 10000) return (value / 10000).toFixed(1) + '万'
  return String(value)
}

const SEED_SKILLHUB_FILTERS: Record<SkillHubTab, string[]> = {
  '专家': ['全部', '金融', '科技', '设计', '营销', '法律', '学术', '教育', '人力资源', '电商', '媒体', '医疗', '玄学'],
  '技能': ['全部', '办公效率', '开发编程', '知识管理', '生活服务', '数据分析'],
}

function SkillHubMark({ icon, name, tone }: { icon?: string | undefined; name: string; tone: string }) {
  const [broken, setBroken] = useState(false)
  if (icon && !broken) return <span className="lumo-skillhub-mark has-icon" data-tone={tone}><img src={icon} alt="" loading="lazy" onError={() => setBroken(true)} /></span>
  return <span className="lumo-skillhub-mark" data-tone={tone}>{name.replace(/^[\w.-]+\//, '').slice(0, 1).toUpperCase()}</span>
}

function SkillHubCard({ children, tone, index }: { children: ReactNode; tone: string; index: number }) {
  return <article className="lumo-skillhub-card" data-tone={tone} style={{ '--lumo-order': String(index) } as CSSProperties}>{children}</article>
}

/**
 * 宿主 dsh 当前生效的模型（provider + model）。
 *
 * 创建 / 编辑专家不再让用户手填 Provider 与模型，而是沿用「当前选中的模型」。
 * 该状态归宿主所有：`ctx.sessions` 给出当前会话，`ctx.modelDirectories` 给出该会话
 * 解析后的生效模型（未显式选过时回落到模型目录的默认值）。
 *
 * Lumo 的 Surface 拿不到 ctx（`SkillHubSurface` 只接收 onClose，`shell.overlay` 的
 * PropsRuntime 只带 input / inputActions），所以由 `apply()` 在装配时把这个解析器
 * 挂到模块级变量上。**按需解析而不是订阅**：表单打开与提交各解析一次，
 * 避免为一个只读展示去维护跨插件的订阅生命周期。
 */
interface HostModelSelection { provider: string; model: string }

let hostModelResolver: (() => HostModelSelection | undefined) | undefined

function resolveHostModel(): HostModelSelection | undefined {
  try { return hostModelResolver?.() } catch { return undefined }
}

/**
 * `ctx.sessions` 的最小投影：只用到「当前会话 id」。无会话时为 undefined
 * （见 ui-conversation 的 `sessions.list.getSnapshot().current`）。
 */
interface LumoHostSessions {
  list: { getSnapshot(): { current?: string | null } }
}

/**
 * `ctx.modelDirectories` 的最小投影。`directoryFor` 返回该会话共享的模型目录
 * （与 /model 弹窗同一份状态），其 store 快照的 `current` 即生效模型——未显式
 * 选过时它已经回落到目录默认值，目录尚未加载完则为 null。未知会话会抛错，
 * 由 resolveHostModel 的 try/catch 兜住并退回手填字段。
 */
interface LumoHostModelDirectories {
  directoryFor(sessionId: string): { store: { getSnapshot(): { current?: { provider?: string; model?: string } | null } } }
}

export function installHostModelResolver(ctx: ClientContext): void {
  // 创建 / 编辑专家沿用「宿主当前选中的模型」：sessions 给出当前会话，modelDirectories
  // 给出该会话解析后的生效模型。Surface 拿不到 ctx，所以在这里把解析器挂到模块级变量上
  // （见 hostModelResolver 的说明）。与 inputTriggers 同理用 ctx.inject 等这两个服务就绪，
  // 避免和它们的装配顺序耦合；任一缺失时解析器保持 undefined，表单会自动退回手填字段。
  ctx.inject(['sessions', 'modelDirectories'], (modelCtx) => {
    const sessions = modelCtx.get('sessions') as LumoHostSessions | undefined
    const modelDirectories = modelCtx.get('modelDirectories') as LumoHostModelDirectories | undefined
    if (sessions === undefined || modelDirectories === undefined) return
    hostModelResolver = () => {
      const sessionId = sessions.list.getSnapshot().current
      if (sessionId === undefined || sessionId === null) return undefined
      const current = modelDirectories.directoryFor(sessionId).store.getSnapshot().current
      if (current === undefined || current === null) return undefined
      const provider = String(current.provider ?? '').trim()
      const model = String(current.model ?? '').trim()
      return provider === '' || model === '' ? undefined : { provider, model }
    }
    modelCtx.effect(() => () => { hostModelResolver = undefined }, 'lumo-ui: host model selection bridge')
  })
}

export function SkillHubSurface({ onClose }: { onClose: () => void }) {
  const tabsId = useId()
  const capability = useClusterCapabilities(api)
  const [tab, setTab] = useState<SkillHubTab>('专家')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('全部')
  // 输入 320ms 防抖后提交；切 tab 时立即清空，避免带着旧关键词查询新 tab。
  const [committedQuery, setCommittedQuery] = useState('')
  const [catalog, setCatalog] = useState<SkillHubCatalog | null>(null)
  const [result, setResult] = useState<SkillHubSearchResult | null>(null)
  const [skills, setSkills] = useState<SkillHubSkill[]>([])
  const [packs, setPacks] = useState<SkillHubPack[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(true)
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [searchRevision, setSearchRevision] = useState(0)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [installing, setInstalling] = useState('')
  const [experts, setExperts] = useState<AgentPreset[]>([])
  const [expertDirectoryState, setExpertDirectoryState] = useState<OptionalApiResult<{ agent_presets: AgentPreset[] }>['state']>('unavailable')
  const [expertDirectoryError, setExpertDirectoryError] = useState('')
  const [expertDirectoryLocal, setExpertDirectoryLocal] = useState(false)
  const [createExpertOpen, setCreateExpertOpen] = useState(false)
  const [creatingExpert, setCreatingExpert] = useState(false)
  const [editingExpert, setEditingExpert] = useState<AgentPreset | null>(null)
  const expertEditorRef = useRef<HTMLFormElement>(null)
  const [savingExpert, setSavingExpert] = useState(false)
  const [deletingExpert, setDeletingExpert] = useState('')
  // 宿主当前选中的模型；解析不到时保留手填字段（否则服务端 requiredString 会直接 400）。
  const [hostModel, setHostModel] = useState<HostModelSelection | undefined>(undefined)
  const bridge = useNativeConversationBridge()
  const allLabel = '全部'
  // 表单打开时解析一次宿主当前模型；提交时会再解析一次（见 createExpert / updateExpert），
  // 这样表单开着时用户切换了模型也不会写进过期的值。
  useEffect(() => {
    if (!createExpertOpen && editingExpert === null) { setHostModel(undefined); return }
    setHostModel(resolveHostModel())
  }, [createExpertOpen, editingExpert])
  const listEndRef = useRef<HTMLDivElement>(null)
  const loadMoreRef = useRef<() => void>(() => {})
  const searchSeq = useRef(0)
  const loadSeq = useRef(0)

  useEffect(() => { const timer = window.setTimeout(() => setCommittedQuery(query.trim()), 320); return () => window.clearTimeout(timer) }, [query])

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true); setError('')
    const [catalogResult, directoryResult] = await Promise.allSettled([
      api<SkillHubCatalog>('/lumo/api/skillhub/catalog'),
      optionalApi<{ agent_presets: AgentPreset[]; local?: boolean }>('/lumo/api/agent-presets', { agent_presets: [], local: false }),
    ])
    if (loadSeq.current !== seq) return
    if (catalogResult.status === 'fulfilled') {
      setCatalog(catalogResult.value); setNotice(catalogResult.value.notice ?? '')
    } else setError(catalogResult.reason instanceof Error ? catalogResult.reason.message : String(catalogResult.reason))
    if (directoryResult.status === 'fulfilled') {
      const expertDirectory = directoryResult.value
      setExperts(expertDirectory.data.agent_presets ?? [])
      setExpertDirectoryLocal(expertDirectory.data.local === true)
      setExpertDirectoryState(expertDirectory.state)
      setExpertDirectoryError(expertDirectory.error ?? '')
    } else { setExpertDirectoryState('unavailable'); setExpertDirectoryError(String(directoryResult.reason)) }
    setLoading(false)
  }, [])
  useEffect(() => { void load(); return () => { loadSeq.current++; searchSeq.current++ } }, [load])
  const refresh = () => { setSearchRevision(value => value + 1); void load() }

  // 列表恒为 SkillHub 实时分页（浏览也是第 1 页）：服务端按 page/pageSize 翻页并
  // 返回真实 total，因此 tab/关键词/分类变化时重载第 1 页即可，滚动由哨兵追加。
  useEffect(() => {
    const seq = ++searchSeq.current
    setSearching(true); setSearchError('')
    const params = new URLSearchParams({ kind: SKILLHUB_KIND[tab], q: committedQuery, category: filter === allLabel ? '' : filter, page: '1', limit: String(SKILLHUB_PAGE_SIZE) })
    api<SkillHubSearchResult>('/lumo/api/skillhub/search?' + params.toString())
      .then(next => {
        if (searchSeq.current !== seq) return
        setResult(next); setSkills(next.skills ?? []); setPacks(next.packs ?? []); setTotal(next.total); setPage(next.page ?? 1)
      })
      .catch(reason => {
        if (searchSeq.current !== seq) return
        setResult(null); setSkills([]); setPacks([]); setTotal(0); setPage(1)
        setSearchError(reason instanceof Error ? reason.message : String(reason))
      })
      .finally(() => { if (searchSeq.current === seq) setSearching(false) })
    return () => { searchSeq.current++ }
  }, [tab, committedQuery, filter, allLabel, searchRevision])

  const install = async (kind: SkillHubKind, id: string, name: string) => {
    if (installing !== '' || catalog?.canInstall === false) return
    setInstalling(kind + ':' + id); setNotice('')
    try {
      const next = await api<SkillHubCatalog>('/lumo/api/skillhub/install', { method: 'POST', body: JSON.stringify({ kind, id }) })
      setCatalog(next)
      setNotice(next.notice ?? '「' + name + '」已安装。')
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : String(reason))
      try { setCatalog(await api<SkillHubCatalog>('/lumo/api/skillhub/catalog?cached=1')) } catch { /* keep the installation error */ }
    }
    finally { setInstalling('') }
  }

  const createExpert = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (creatingExpert) return
    const form = event.currentTarget
    const fields = new FormData(form)
    const name = String(fields.get('name') ?? '').trim()
    const description = String(fields.get('description') ?? '').trim()
    // 沿用宿主当前选中的模型；解析不到时才回落到手填字段（那时表单会显示这两个输入）。
    const active = resolveHostModel() ?? hostModel
    const provider = active?.provider ?? String(fields.get('provider') ?? '').trim()
    const modelRef = active?.model ?? String(fields.get('model_ref') ?? '').trim()
    const outputProfile = String(fields.get('output_profile') ?? TEXT_OUTPUT_PROFILE)
    const systemPromptRef = String(fields.get('system_prompt_ref') ?? '').trim()
    if (!name || !description) {
      setNotice('请填写专家名称与职责说明。')
      return
    }
    if (!provider || !modelRef) {
      setNotice('没有解析到当前选中的模型，请先选择模型，或填写 Provider 与模型。')
      return
    }
    const profileError = agentOutputProfileError(outputProfile, { system_prompt_ref: systemPromptRef, connector_ids: [], knowledge_space_ids: [] }, capability?.clusterReady === true && !expertDirectoryLocal)
    if (profileError) { setNotice(profileError); return }
    setCreatingExpert(true); setNotice('')
    try {
      const expert = await api<AgentPreset>('/lumo/api/agent-presets', {
        method: 'POST',
        body: JSON.stringify({
          name, description, provider, model_ref: modelRef,
          project_id: String(fields.get('project_id') ?? '').trim(),
          system_prompt_ref: systemPromptRef, output_profile: outputProfile,
          connector_ids: [], knowledge_space_ids: [], max_concurrency: 1,
          max_budget_cents: 0, timeout_seconds: 3600, max_delegation_depth: 0,
        }),
      })
      setExperts(current => [...current.filter(item => item.id !== expert.id), expert])
      setExpertDirectoryState('ok'); setExpertDirectoryError('')
      form.reset(); setCreateExpertOpen(false)
      setNotice(`专家「${name}」已创建，可在项目中继续配置技能与资源。`)
    } catch (reason) {
      setNotice(reason instanceof Error ? reason.message : String(reason))
    } finally { setCreatingExpert(false) }
  }

  const updateExpert = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (editingExpert === null || savingExpert) return
    const form = event.currentTarget
    const fields = new FormData(form)
    // 与创建一致：沿用宿主当前选中的模型，解析不到才回落到手填字段。
    const active = resolveHostModel() ?? hostModel
    const outputProfile = String(fields.get('output_profile') ?? TEXT_OUTPUT_PROFILE)
    const systemPromptRef = String(fields.get('system_prompt_ref') ?? '').trim()
    const profileError = agentOutputProfileError(outputProfile, { system_prompt_ref: systemPromptRef, connector_ids: editingExpert.connector_ids, knowledge_space_ids: editingExpert.knowledge_space_ids }, capability?.clusterReady === true && !expertDirectoryLocal)
    if (profileError) { setNotice(profileError); return }
    setSavingExpert(true); setNotice('')
    try {
      const updated = await api<AgentPreset>(`/lumo/api/agent-presets/${encodeURIComponent(editingExpert.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          revision: editingExpert.revision,
          name: String(fields.get('name') ?? '').trim(), description: String(fields.get('description') ?? '').trim(),
          provider: active?.provider ?? String(fields.get('provider') ?? '').trim(), model_ref: active?.model ?? String(fields.get('model_ref') ?? '').trim(),
          project_id: String(fields.get('project_id') ?? '').trim(), system_prompt_ref: systemPromptRef, output_profile: outputProfile,
          max_concurrency: Number(fields.get('max_concurrency') ?? 1),
        }),
      })
      setExperts(current => current.map(item => item.id === updated.id ? updated : item))
      const submittedEditorStillOpen = expertEditorRef.current === form
      setEditingExpert(current => current?.id !== updated.id ? current
        : submittedEditorStillOpen ? null : { ...current, revision: updated.revision })
      setNotice(`专家「${updated.name}」已更新。`)
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setSavingExpert(false) }
  }

  const deleteExpert = async (expert: AgentPreset) => {
    setDeletingExpert(expert.id); setNotice('')
    try {
      await api(`/lumo/api/agent-presets/${encodeURIComponent(expert.id)}`, { method: 'DELETE' })
      setExperts(current => current.filter(item => item.id !== expert.id))
      setEditingExpert(current => current?.id === expert.id ? null : current)
      setNotice(`专家「${expert.name}」已删除。`)
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { setDeletingExpert('') }
  }

  const installedSkills = new Set(catalog?.installed.skills ?? [])
  const installedPacks = new Set(catalog?.installed.packs ?? [])
  const installedPlugins = new Set(catalog?.installed.plugins ?? [])

  const categoryKey = tab === '技能' ? 'skills' : 'packs'
  const filters = catalog?.categories?.[categoryKey]?.length ? catalog.categories[categoryKey] : SEED_SKILLHUB_FILTERS[tab]

  const loadedCount = tab === '技能' ? skills.length : packs.length
  const hasMore = total > 0 && loadedCount < total

  const mention = (kind: SkillHubKind, id: string) => {
    const names = catalog?.installed.commands?.[`${kind}:${id}`] ?? []
    try {
      if (prepareSkillConversation(names, bridge)) onClose()
      else setNotice('对话服务正在连接，请稍后再试。')
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : String(reason)) }
  }

  // 底哨兵：滚近末尾就翻页追加。服务端没有总页数，按 loaded < total 判断；排序分页
  // 可能漂移，追加时按 id 去重。jsdom 没有 IntersectionObserver 时跳过（测试确定性）。
  useEffect(() => {
    if (!hasMore || searchError || typeof IntersectionObserver === 'undefined') return
    const node = listEndRef.current
    if (node === null) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) loadMoreRef.current()
    }, { root: null, rootMargin: '320px 0px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasMore, page, searching, searchError, tab, committedQuery, filter])

  const loadMore = () => {
    if (searching || !hasMore) return
    const seq = ++searchSeq.current
    const nextPage = page + 1
    setSearching(true); setSearchError('')
    const params = new URLSearchParams({ kind: SKILLHUB_KIND[tab], q: committedQuery, category: filter === allLabel ? '' : filter, page: String(nextPage), limit: String(SKILLHUB_PAGE_SIZE) })
    api<SkillHubSearchResult>('/lumo/api/skillhub/search?' + params.toString())
      .then(next => {
        if (searchSeq.current !== seq) return
        setResult(next); setTotal(next.total); setPage(next.page ?? nextPage)
        const seenSkills = new Set(skills.map(item => item.id))
        const seenPacks = new Set(packs.map(item => item.id))
        const nextSkills = (next.skills ?? []).filter(item => !seenSkills.has(item.id))
        const nextPacks = (next.packs ?? []).filter(item => !seenPacks.has(item.id))
        setSkills(current => [...current, ...nextSkills])
        setPacks(current => [...current, ...nextPacks])
        // 深层翻页若返回空（或全被去重），说明 service 已到底：把 total 收敛到已加载数防止空转。
        if (nextSkills.length + nextPacks.length === 0) setTotal(loadedCount)
      })
      .catch(reason => { if (searchSeq.current === seq) setSearchError(reason instanceof Error ? reason.message : String(reason)) })
      .finally(() => { if (searchSeq.current === seq) setSearching(false) })
  }
  loadMoreRef.current = loadMore

  const toneFor = (value: string) => skillhubTagAccent[value] ?? 'mint'
  const installedCount = installedSkills.size + installedPacks.size + installedPlugins.size
  const source = result?.source ?? catalog?.source
  const sourceLabel = source === 'skillhub' ? 'SkillHub 实时' : source === 'cache' ? '本地缓存' : source === 'seed' ? '内置示例' : '同步中'
  const expertDirectoryMessage = expertDirectoryError.trim() === 'CLUSTER_ONLY'
    ? '当前部署未启用专属专家目录；创建和管理专属专家需集群模式。'
    : expertDirectoryError || '当前部署只提供 SkillHub 专家模板；连接治理服务后可创建和管理专属专家。'
  const syncedAt = catalog ? new Date(catalog.generatedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : ''
  const switchTab = (next: SkillHubTab) => { if (next === tab) return; setTab(next); setCreateExpertOpen(false); setEditingExpert(null); setQuery(''); setFilter('全部'); setCommittedQuery(''); setSkills([]); setPacks([]); setTotal(0); setPage(1); setResult(null) }
  const visibleExperts = experts.filter(expert => filter === allLabel && `${expert.name} ${expert.description ?? ''} ${expert.provider} ${expert.model_ref}`.toLowerCase().includes(query.trim().toLowerCase()))

  const actions = (kind: SkillHubKind, id: string, name: string, installed: boolean, label = '安装') => {
    const busy = installing === (kind + ':' + id)
    if (installed) return <><span className="lumo-skillhub-installed">已安装</span>{catalog?.installed.commands?.[`${kind}:${id}`]?.length ? <button type="button" className="lumo-button lumo-secondary" onClick={() => mention(kind, id)} aria-label={'在对话中使用 ' + name}>用于对话</button> : <span className="lumo-skillhub-installed">自动调用</span>}</>
    if (catalog?.canInstall === false) return <span className="lumo-skillhub-installed">仅管理员可安装</span>
    if (busy) return <span className="lumo-skillhub-installing"><BusyButton className="lumo-primary" busy>{label}</BusyButton><em>正在安装…</em><span className="lumo-skillhub-progress" role="progressbar" aria-label={`正在安装 ${name}`} aria-valuetext="安装中"><i /></span></span>
    return <BusyButton className="lumo-primary" disabled={installing !== '' || catalog === null || loading} onClick={() => void install(kind, id, name)}>{label}</BusyButton>
  }

  return <div className="lumo-surface lumo-skillhub-surface lumo-workspace-page">
    <WorkspaceHero surface="skillhub" onClose={onClose}>
      <div className={'lumo-workspace-status' + (error ? ' degraded' : '')}>
        <b title={syncedAt ? `${syncedAt} 同步` : undefined}><i aria-hidden="true" />{sourceLabel}</b>
        <dl><div><dt>已安装</dt><dd>{installedCount}</dd></div></dl>
        {expertDirectoryState !== 'ok' ? <small>专属专家目录未连接</small> : null}
      </div>
    </WorkspaceHero>
    {error ? <Notice error>{error}<BusyButton busy={loading} onClick={refresh}>重新读取目录</BusyButton></Notice> : null}
    {notice ? <Notice close={() => setNotice('')}>
      {notice.length > 70 ? <details key={notice}><summary>{notice.includes('专家入口暂不可用') ? '部分专家暂不可用，查看详情' : '查看完整提示'}</summary>{notice}</details> : notice}
    </Notice> : null}

    <div className="lumo-skillhub-modebar">
      <div className="lumo-skillhub-tabs" role="tablist" aria-label="技能中心目录" onKeyDown={event => {
        const index = SKILLHUB_TABS.indexOf(tab)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? SKILLHUB_TABS.length - 1 : event.key === 'ArrowRight' ? (index + 1) % SKILLHUB_TABS.length : event.key === 'ArrowLeft' ? (index + SKILLHUB_TABS.length - 1) % SKILLHUB_TABS.length : -1
        if (next < 0) return
        event.preventDefault(); switchTab(SKILLHUB_TABS[next]!)
        event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
      }}>{SKILLHUB_TABS.map(item => <button type="button" role="tab" id={`${tabsId}-${item}`} aria-controls={`${tabsId}-results`} tabIndex={item === tab ? 0 : -1} aria-label={item} aria-selected={item === tab} key={item} className={item === tab ? 'active' : ''} onClick={() => switchTab(item)}><b><Glyph surface={item === '专家' ? 'agents' : 'skills'} />{item}<span>{catalog ? metricValue(item === '技能' ? catalog.counts.skills : catalog.counts.packs + experts.length) : '–'}</span></b></button>)}</div>
      <SkillHubLifecyclePanel request={api} revision={catalog?.generatedAt ?? ''} onChanged={refresh} />
      <div className="lumo-skillhub-mode-actions">
        <BusyButton className="lumo-secondary lumo-refresh-directory" aria-label="刷新" title="刷新" busy={loading || searching} onClick={refresh}>
          {loading || searching ? null : <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M20 4v6h-6M20 10a8 8 0 1 0-.8 6" />
          </svg>}
        </BusyButton>
        {tab === '专家' ? <button type="button" className="lumo-button lumo-primary lumo-new-expert-button" disabled={expertDirectoryState !== 'ok' || savingExpert} title={expertDirectoryState === 'ok' ? undefined : expertDirectoryMessage} aria-expanded={createExpertOpen} onClick={() => { setEditingExpert(null); setCreateExpertOpen(open => !open) }}>{createExpertOpen ? '收起创建' : '＋ 新建专家'}</button>
          : <button type="button" className="lumo-button lumo-secondary" onClick={() => openSurface('skills')}>管理已安装技能</button>}
      </div>
    </div>

    {tab === '专家' && createExpertOpen ? <form className="lumo-expert-create" onSubmit={createExpert}>
      <header><div><span>CREATE EXPERT</span><h2>创建一个专属专家</h2><p>先定义职责和模型，创建后可在项目中继续配置技能、知识与连接器。</p></div><button type="button" className="lumo-quiet" onClick={() => setCreateExpertOpen(false)} aria-label="关闭新建专家">×</button></header>
      <div className="lumo-expert-create-grid">
        <label><span>专家名称</span><input name="name" required maxLength={160} placeholder="例如：合同复核专家" /></label>
        {hostModel === undefined
          ? <>
            <label><span>Provider</span><select name="provider" defaultValue="openai"><option value="openai">OpenAI</option><option value="anthropic">Anthropic</option><option value="deepseek">DeepSeek</option><option value="custom">自定义 Provider</option></select></label>
            <label><span>模型</span><input name="model_ref" required defaultValue="gpt-5" placeholder="例如：gpt-5" /></label>
          </>
          : <div className="wide lumo-expert-model"><span>模型</span><p>沿用当前选中的模型 <b>{hostModel.provider}</b> · <b>{hostModel.model}</b></p></div>}
        <label><span>项目范围</span><input name="project_id" placeholder="留空则对整个 Realm 生效" /></label>
        <AgentOutputProfileField allowFiles={capability?.clusterReady === true && !expertDirectoryLocal} />
        <label className="wide"><span>职责说明</span><textarea name="description" required maxLength={500} rows={3} placeholder="说明它负责什么、如何判断结果，以及哪些事项需要交回给人。" /></label>
        <label className="wide"><span>系统提示引用 <i>可选</i></span><input name="system_prompt_ref" maxLength={256} placeholder="受保护配置中的引用名称" /></label>
      </div>
      <footer><small>{expertDirectoryState === 'ok' ? '专家会保存为可管理的 Agent 资产。' : '当前部署尚未连接专家资产目录，提交时会保留明确错误。'}</small><span><button type="button" className="lumo-button lumo-secondary" onClick={() => setCreateExpertOpen(false)}>取消</button><BusyButton type="submit" busy={creatingExpert} className="lumo-primary">创建专家</BusyButton></span></footer>
    </form> : null}

    {tab === '专家' && editingExpert ? <form key={editingExpert.id} ref={expertEditorRef} className="lumo-expert-create" onSubmit={updateExpert}>
      <header><div><span>EDIT EXPERT</span><h2>编辑专家</h2><p>修改会保存到专家目录，并立即反映在当前列表中。</p></div><button type="button" className="lumo-quiet" onClick={() => setEditingExpert(null)} aria-label="关闭编辑专家">×</button></header>
      <div className="lumo-expert-create-grid">
        <label><span>专家名称</span><input name="name" required maxLength={160} defaultValue={editingExpert.name} /></label>
        {hostModel === undefined
          ? <>
            <label><span>Provider</span><input name="provider" required maxLength={128} defaultValue={editingExpert.provider} /></label>
            <label><span>模型</span><input name="model_ref" required maxLength={256} defaultValue={editingExpert.model_ref} /></label>
          </>
          : <div className="wide lumo-expert-model"><span>模型</span><p>保存后沿用当前选中的模型 <b>{hostModel.provider}</b> · <b>{hostModel.model}</b>；原为 {editingExpert.provider} · {editingExpert.model_ref}</p></div>}
        <label><span>最大并发</span><input name="max_concurrency" required type="number" min={1} max={1000} defaultValue={editingExpert.max_concurrency} /></label>
        <label><span>项目范围</span><input name="project_id" maxLength={128} defaultValue={editingExpert.project_id ?? ''} placeholder="留空则对整个 Realm 生效" /></label>
        <AgentOutputProfileField profile={editingExpert.output_profile} allowFiles={capability?.clusterReady === true && !expertDirectoryLocal} />
        <label><span>系统提示引用</span><input name="system_prompt_ref" maxLength={256} defaultValue={editingExpert.system_prompt_ref ?? ''} /></label>
        <label className="wide"><span>职责说明</span><textarea name="description" required maxLength={500} rows={3} defaultValue={editingExpert.description ?? ''} /></label>
      </div>
      <footer><small>当前修订 {editingExpert.revision}；若数据已被更新，会提示刷新后重试。</small><span><button type="button" className="lumo-button lumo-secondary" onClick={() => setEditingExpert(null)}>取消</button><BusyButton type="submit" busy={savingExpert} className="lumo-primary">保存修改</BusyButton></span></footer>
    </form> : null}

    <div className="lumo-skillhub-browser">
      <aside className="lumo-skillhub-facet">
        <header><b>领域筛选</b><small>{tab === '专家' ? '按协作场景' : '按单项能力'}</small></header>
        <div className="lumo-skillhub-filters" role="group" aria-label={skillhubTabMeta[tab].label + '分类'}>{filters.map(tag => <button type="button" key={tag} aria-pressed={filter === tag} data-tone={toneFor(tag)} className={filter === tag ? 'active' : ''} onClick={() => setFilter(tag)}>{tag}</button>)}</div>
        <p>筛选只作用于当前目录，切换专家与技能时会重置。</p>
      </aside>
      <section className="lumo-skillhub-results" role="tabpanel" id={`${tabsId}-results`} aria-labelledby={`${tabsId}-${tab}`} tabIndex={0} aria-busy={loading || searching}>
        <div className="lumo-skillhub-toolbar">
          <label className="lumo-skillhub-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.2-4.2" /></svg><input value={query} onChange={event => setQuery(event.target.value)} placeholder={skillhubTabMeta[tab].placeholder} aria-label={'搜索' + skillhubTabMeta[tab].label} />{query ? <button type="button" aria-label="清空搜索" onClick={() => setQuery('')}>×</button> : null}{searching ? <i className="lumo-skillhub-spinner" aria-hidden="true" /> : null}</label>
          <span className="lumo-skillhub-count">{searching && loadedCount === 0 ? '正在查询目录…' : tab === '专家' ? `我的专家 ${visibleExperts.length} · 模板 ${metricValue(total)}` : `共 ${metricValue(total)} 个技能${hasMore ? ` · 已加载 ${loadedCount}` : ''}`}</span>
        </div>

    {searchError ? <Notice error>{searchError}<BusyButton busy={searching} onClick={() => loadedCount > 0 ? loadMore() : setSearchRevision(value => value + 1)}>重试查询</BusyButton></Notice> : null}
    {loading || (searching && loadedCount === 0 && visibleExperts.length === 0) ? <div className="lumo-skillhub-grid" role="status" aria-label="正在加载目录">{[0, 1, 2, 3, 4, 5].map(index => <div className="lumo-skeleton-skill" key={index}><span /><div><b /><i /><i /></div></div>)}</div>
      : tab === '技能' ? (skills.length ? <div className="lumo-skillhub-grid">{skills.map((skill, index) => <SkillHubCard key={skill.id} index={index} tone={toneFor(skill.tag)}>
        <header><SkillHubMark icon={skill.icon} name={skill.name} tone={toneFor(skill.tag)} /><div className="lumo-skillhub-title"><b title={skill.name}>{skill.name}</b><small>{skill.publisher ? skill.publisher + ' · ' : ''}{skill.source}{skill.verified ? <em className="lumo-skillhub-verified">✓ 认证</em> : null}</small></div></header>
        <p>{skill.description || '暂无描述。'}</p>
        <div className="lumo-skillhub-chips"><span className="lumo-skillhub-tag" data-tone={toneFor(skill.tag)}>{skill.tag}</span>{skill.apiKey ? <span className="lumo-skillhub-key">需 API Key</span> : null}{(skill.tags ?? []).slice(0, 2).map(tag => <span key={tag} className="lumo-skillhub-tag">{tag}</span>)}</div>
        <footer><span className="lumo-skillhub-stats"><span>★ {skill.rating}</span><span>下载 {metricValue(skill.downloads)}</span><code>/{skill.command}</code></span><span className="lumo-skillhub-actions">{actions('skill', skill.id, skill.name, installedSkills.has(skill.id))}</span></footer>
      </SkillHubCard>)}</div> : <Empty>{skillhubTabMeta[tab].empty}</Empty>)
      : <div className="lumo-expert-directory">
        {visibleExperts.length ? <section className="lumo-expert-block"><header><div><b>我的专家</b><span>已创建、可继续治理的 Agent 资产</span></div><em>{visibleExperts.length}</em></header><div className="lumo-skillhub-grid">{visibleExperts.map((expert, index) => <SkillHubCard key={expert.id} index={index} tone="mint">
          <header><span className="lumo-skillhub-mark lumo-expert-mark" data-tone="mint">{expert.name.slice(0, 1)}</span><div className="lumo-skillhub-title"><b title={expert.name}>{expert.name}</b><small>{expert.provider} · {expert.model_ref}</small></div><span className={`lumo-expert-status ${expert.status}`}>{expert.status === 'active' ? '已启用' : '已停用'}</span></header>
          <p>{expert.description || '尚未填写职责说明。'}</p>
          <div className="lumo-skillhub-chips"><span className="lumo-skillhub-tag" data-tone="mint">专属专家</span><span className="lumo-skillhub-tag">{agentOutputProfileLabel(expert.output_profile)}</span>{expert.project_id ? <span className="lumo-skillhub-tag">项目 · {expert.project_id}</span> : <span className="lumo-skillhub-tag">全 Realm</span>}</div>
          <footer><span className="lumo-skillhub-stats"><span>并发 {expert.max_concurrency}</span><span>版本 {expert.version}</span></span><span className="lumo-skillhub-actions"><button type="button" className="lumo-button lumo-secondary" onClick={() => { setCreateExpertOpen(false); setEditingExpert(expert) }}>编辑</button>{expertDirectoryLocal ? <ConfirmButton busy={deletingExpert === expert.id} confirmLabel="确认删除" onConfirm={() => deleteExpert(expert)}>删除</ConfirmButton> : null}</span></footer>
        </SkillHubCard>)}</div></section> : expertDirectoryState !== 'ok' ? <div className="lumo-expert-directory-note"><b>专属专家目录未连接</b><p>{expertDirectoryMessage}</p></div> : null}
        <section className="lumo-expert-block"><header><div><b>专家模板</b><span>按场景预装的一组技能，可直接加入工作区</span></div><em>{metricValue(total)}</em></header>{packs.length ? <div className="lumo-skillhub-grid">{packs.map((pack, index) => <SkillHubCard key={pack.id} index={index} tone={toneFor(pack.category)}>
          <header><SkillHubMark icon={pack.icon} name={pack.name} tone={toneFor(pack.category)} /><div className="lumo-skillhub-title"><b title={pack.name}>{pack.name}</b><small>{pack.role || '通用专家'} · {pack.source}</small></div></header>
          <p>{pack.description || '暂无描述。'}</p>
          <div className="lumo-skillhub-chips"><span className="lumo-skillhub-tag" data-tone={toneFor(pack.category)}>{pack.category}</span><span className="lumo-skillhub-tag">包含 {pack.skills} 个技能</span></div>
          <footer><span className="lumo-skillhub-stats" /><span className="lumo-skillhub-actions">{actions('pack', pack.id, pack.name, installedPacks.has(pack.id), '添加专家')}</span></footer>
        </SkillHubCard>)}</div> : <Empty>{skillhubTabMeta[tab].empty}</Empty>}</section>
      </div>}
        {!loading && hasMore ? <div ref={listEndRef} className="lumo-skillhub-more"><BusyButton busy={searching} className="lumo-secondary" onClick={loadMore}>加载更多{tab === '技能' ? '技能' : '专家模板'}</BusyButton></div> : null}
      </section>
    </div>
  </div>
}
