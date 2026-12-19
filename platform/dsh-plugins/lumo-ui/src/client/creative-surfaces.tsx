import { CreativeContextFields, useCreativeContext } from './creative-context.tsx'
import { creativePrompt, refreshCreativeMaterials, startCreativeConversation, takeKnowledgeCreation, type CreativeMaterials } from './creative-handoff.ts'
import { localizedSkillName, localizedProvider, localizedSkillDescription, localizedSkillWhenToUse, type RuntimeSkill } from './skill-labels.ts'
import { optionalApi } from './api.ts'
import { Glyph, BusyButton, Empty, WorkspaceHero } from './surface-shell.tsx'
import { useFocusTrap } from './focus-trap.ts'
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import type { NativeConversationBridge } from './conversation-bridge.ts'

interface SkillSnapshot { complete: boolean; skills: RuntimeSkill[]; error?: string }
const designFormats = [
  { id: 'ui', label: '界面原型', icon: '⌘', prompt: '为当前项目建立一个清晰的核心任务界面，先锁定信息层级、状态与主操作。' },
  { id: 'wireframe', label: '线框图', icon: '▦', prompt: '梳理关键流程的低保真线框，标出用户决策点与异常分支。' },
  { id: 'mobile', label: '移动应用', icon: '▯', prompt: '把核心流程压缩为移动端单手可完成的任务路径，并定义反馈状态。' },
  { id: 'brand', label: '品牌视觉', icon: '◇', prompt: '建立品牌视觉方向、字体、色彩和可复用图形语言。' },
  { id: 'deck', label: '演示文稿', icon: '▤', prompt: '为演示文稿建立版式与视觉叙事，产物仍由开放设计工作流执行。' },
  { id: 'document', label: '文档', icon: '▧', prompt: '把内容组织成清晰、可阅读并可继续编辑的视觉文档。' },
] as const

type CreativeSurface = 'design' | 'presentation'
type CreativeExample = {
  id: string
  skillName: string
  kind: string
  title: string
  description: string
  className: string
  prompt: string
  seed: string
}

const creativePreviewClasses: Record<CreativeSurface, readonly string[]> = {
  design: ['sunset', 'blueprint', 'mosaic', 'mobile'],
  presentation: ['violet', 'blue', 'green', 'orange', 'cyan', 'purple'],
}

function isCreativeSkill(skill: RuntimeSkill, surface: CreativeSurface): boolean {
  const searchable = `${skill.name} ${skill.description} ${skill.whenToUse ?? ''}`.toLowerCase()
  if (surface === 'presentation') {
    if (skillCommandName(skill.name) === 'open-design') return false
    return /ppt|presentation|slide|deck|演示|幻灯/u.test(searchable)
  }
  return /open[- ]?design|prototype|landing|dashboard|visual|design|image|原型|落地页|看板|视觉/u.test(searchable)
}

function skillCommandName(name: string): string {
  return name.replace(/^.*\//u, '')
}

function creativeExamples(snapshot: SkillSnapshot, surface: CreativeSurface): CreativeExample[] {
  const classes = creativePreviewClasses[surface]
  return snapshot.skills
    .filter(skill => skill.invocation.userInvocable && isCreativeSkill(skill, surface))
    .map((skill, index) => {
      const title = localizedSkillName(skill.name)
      const description = localizedSkillDescription(skill)
      const seed = localizedSkillWhenToUse(skill)
      return {
        id: `${surface}:${skill.name}`,
        skillName: skill.name,
        kind: localizedProvider(skill.provider),
        title,
        description,
        className: classes[index % classes.length]!,
        prompt: seed,
        seed,
      }
    })
}

function useRuntimeSkills(): SkillSnapshot | null {
  const [snapshot, setSnapshot] = useState<SkillSnapshot | null>(null)
  useEffect(() => {
    let mounted = true
    void optionalApi<SkillSnapshot>('/lumo/api/skills', { complete: false, skills: [] }).then(next => {
      if (mounted) setSnapshot({ ...next.data, ...(next.error === undefined ? {} : { error: next.error }) })
    })
    return () => { mounted = false }
  }, [])
  return snapshot
}

interface SkillDemo { id: string; skill: string; title: string; summary: string; kind: 'image' | 'html'; url: string }
interface SkillDemoSnapshot { complete: boolean; demos: SkillDemo[]; error?: string }

function useSkillDemos(): SkillDemoSnapshot | null {
  const [snapshot, setSnapshot] = useState<SkillDemoSnapshot | null>(null)
  useEffect(() => {
    let mounted = true
    void optionalApi<SkillDemoSnapshot>('/lumo/api/skills/demos', { complete: false, demos: [] }).then(next => {
      if (mounted) setSnapshot({ ...next.data, ...(next.error === undefined ? {} : { error: next.error }) })
    })
    return () => { mounted = false }
  }, [])
  return snapshot
}

/** 原生示例卡片：图片直接 <img>，HTML 示例放进无权限的 iframe，绝不再画 CSS 假预览。 */
function SkillDemoCard({ demo, label, onPick }: { demo: SkillDemo; label: string; onPick: (demo: SkillDemo) => void }) {
  return <button type="button" className="lumo-demo-card" aria-label={`使用原生示例：${demo.title}`} onClick={() => onPick(demo)}>
    <span className="lumo-demo-frame">{demo.kind === 'html'
      ? <iframe src={demo.url} title={demo.title} sandbox="" loading="lazy" tabIndex={-1} />
      : <img src={demo.url} alt="" loading="lazy" />}</span>
    <span><small>{label}</small><b>{demo.title}</b>{demo.summary ? <em>{demo.summary}</em> : null}</span>
  </button>
}

interface GalleryPage { title: string; description: string; url: string }
interface GalleryCollection { id: string; title: string; description: string; category: string; tags: string[]; cover: string; pages: GalleryPage[]; downloads: Array<{ label: string; url: string }> }
interface Gallery { skill: 'ppt-master' | 'open-design'; title: string; source: string; fetchedAt: string; collections: GalleryCollection[] }
type GalleryState = { available: true; gallery: Gallery } | { available: false; skill: string; error: string }

/** 上游技能项目自己公开的完整样例（经宿主同源代理）；不可达时 available=false，页面回退到本地模板。 */
function useUpstreamGallery(skill: Gallery['skill']): GalleryState | null {
  const [state, setState] = useState<GalleryState | null>(null)
  useEffect(() => {
    let mounted = true
    void optionalApi<GalleryState>(`/lumo/api/skills/demos/upstream?skill=${skill}`, { available: false, skill, error: '' }).then(next => {
      if (!mounted) return
      setState(next.data.available ? next.data : { available: false, skill, error: next.error ?? next.data.error })
    })
    return () => { mounted = false }
  }, [skill])
  return state
}

function galleryCategories(collections: GalleryCollection[]): string[] {
  return ['全部', ...new Set(collections.map(item => item.category))]
}

type GalleryFocus = { collection: GalleryCollection; index: number }

/** 资源失败时保留样例信息；查看器内可以重新请求当前图片。 */
function GalleryImage({ src, title, lazy = false, retry = false }: { src: string; title: string; lazy?: boolean; retry?: boolean }) {
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  return <span className="lumo-gallery-image">{failed
    ? <span className="lumo-gallery-image-error" role="status"><span>预览图片暂时无法加载</span>{retry ? <BusyButton className="lumo-secondary lumo-small" onClick={() => { setFailed(false); setAttempt(value => value + 1) }}>重新加载图片</BusyButton> : null}</span>
    : <img key={attempt} src={src} alt={title} loading={lazy ? 'lazy' : 'eager'} onError={() => setFailed(true)} />}</span>
}

/**
 * 完整样例查看器：逐页翻看上游样例（PPT 的每一页幻灯片 / OpenDesign 的每张截图），
 * 底部可直接把当前样例送进创作意图。嵌在工作台对话框内部，Esc 只关闭自己。
 */
function GalleryViewer({ focus, useLabel, onIndex, onClose, onUse }: { focus: GalleryFocus; useLabel: string; onIndex: (index: number) => void; onClose: () => void; onUse: (collection: GalleryCollection, page: GalleryPage) => void }) {
  const ref = useRef<HTMLElement>(null)
  const { collection, index } = focus
  const pages = collection.pages
  const page = pages[Math.min(index, pages.length - 1)] ?? pages[0]!
  useFocusTrap(ref, true)
  const step = (delta: number) => { if (pages.length) onIndex((index + delta + pages.length) % pages.length) }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'ArrowRight') { event.preventDefault(); event.stopPropagation(); step(1) }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); event.stopPropagation(); step(-1) }
    else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose() }
  }
  return <div className="lumo-gallery-layer" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
    <section ref={ref} tabIndex={-1} className="lumo-gallery-viewer" role="dialog" aria-modal="true" aria-label={`样例：${collection.title}`} onKeyDown={onKeyDown}>
      <header><div><span className="lumo-eyebrow">{collection.category}</span><b>{collection.title}</b>{collection.description ? <small>{collection.description}</small> : null}</div><div><span className="lumo-gallery-counter" aria-live="polite">{index + 1} / {pages.length}</span><button type="button" className="lumo-quiet" aria-label="关闭样例查看器" onClick={onClose}>×</button></div></header>
      <div className="lumo-gallery-stage"><button type="button" className="lumo-gallery-nav prev" aria-label="上一页" disabled={pages.length < 2} onClick={() => step(-1)}>‹</button><figure><GalleryImage key={page.url} src={page.url} title={page.title} retry /><figcaption><b>{page.title}</b>{page.description ? <span>{page.description}</span> : null}</figcaption></figure><button type="button" className="lumo-gallery-nav next" aria-label="下一页" disabled={pages.length < 2} onClick={() => step(1)}>›</button></div>
      {pages.length > 1 ? <div className="lumo-gallery-strip" role="tablist" aria-label="样例页面">{pages.map((item, position) => <button type="button" role="tab" key={`${collection.id}:${String(position)}`} aria-selected={position === index} aria-label={`第 ${String(position + 1)} 页：${item.title}`} className={position === index ? 'active' : ''} onClick={() => onIndex(position)}><GalleryImage key={item.url} src={item.url} title="" lazy /></button>)}</div> : null}
      <footer><div>{collection.downloads.map(item => <a key={item.url} href={item.url} target="_blank" rel="noreferrer noopener">{item.label}</a>)}</div><BusyButton className="lumo-primary" onClick={() => onUse(collection, page)}>{useLabel}</BusyButton></footer>
    </section>
  </div>
}

function GalleryCollectionCard({ collection, onOpen }: { collection: GalleryCollection; onOpen: (collection: GalleryCollection, index: number) => void }) {
  return <button type="button" className="lumo-gallery-card" aria-label={`查看样例：${collection.title}`} onClick={() => onOpen(collection, 0)}>
    <span className="lumo-demo-frame"><GalleryImage key={collection.cover} src={collection.cover} title="" lazy /></span>
    <span><small>{collection.category} · {collection.pages.length} 页</small><b>{collection.title}</b>{collection.description ? <em>{collection.description}</em> : null}{collection.tags.length ? <span className="lumo-gallery-tags">{collection.tags.slice(0, 4).map(tag => <i key={tag}>{tag}</i>)}</span> : null}</span>
  </button>
}

function GalleryPageCard({ collection, index, onOpen }: { collection: GalleryCollection; index: number; onOpen: (collection: GalleryCollection, index: number) => void }) {
  const page = collection.pages[index]!
  return <button type="button" className="lumo-gallery-card" aria-label={`查看样例：${page.title}`} onClick={() => onOpen(collection, index)}>
    <span className="lumo-demo-frame"><GalleryImage key={page.url} src={page.url} title="" lazy /></span>
    <span><small>{collection.category}</small><b>{page.title}</b>{page.description ? <em>{page.description}</em> : null}</span>
  </button>
}

type DesignFormatId = (typeof designFormats)[number]['id']
export type CreativeSeed = { kind: 'design'; skillName?: string; formatId?: DesignFormatId; brief?: string } | { kind: 'presentation'; skillName?: string; openHash?: boolean; brief?: string }

interface StudioProps { onConversationStart(): void; bridge: NativeConversationBridge | null; takeCreativeSeed<T extends CreativeSeed['kind']>(kind:T): Extract<CreativeSeed,{kind:T}> | null }

function StudioComposerTools({ format, command, submitLabel, busy = false, disabled = false }: { format: ReactNode; command: string; submitLabel: string; busy?: boolean; disabled?: boolean }) {
  return <div className='lumo-studio-tools'><span>{format}</span><em>/{command}</em><button type='submit' className='lumo-studio-send' aria-label={submitLabel} disabled={disabled || busy}>{busy ? '…' : '↑'}</button></div>
}

export function OpenDesignSurface({ onConversationStart, bridge, takeCreativeSeed }: StudioProps) {
  const creation = useCreativeContext()
  const runtime = useRuntimeSkills()
  const designExamples = runtime === null ? [] : creativeExamples(runtime, 'design')
  const [seed] = useState(() => takeCreativeSeed('design'))
  const [materialSeed] = useState(() => takeKnowledgeCreation('design'))
  const [materials, setMaterials] = useState<CreativeMaterials | undefined>(materialSeed)
  const [sending, setSending] = useState(false)
  const sendPending = useRef(false)
  const sendLifetime = useRef(0)
  useEffect(() => () => { sendLifetime.current++ }, [])
  const creationRef = useRef({ target: creation.target, materials }); creationRef.current = { target: creation.target, materials }
  const seededExample = designExamples.find(example => example.skillName === seed?.skillName) ?? null
  const [selectedExample, setSelectedExample] = useState<CreativeExample | null>(null)
  const [format, setFormat] = useState<DesignFormatId>(() => seed?.formatId ?? (materialSeed?.kind === 'report' ? 'document' : 'ui'))
  const [category, setCategory] = useState('全部')
  const [brief, setBrief] = useState(seed?.brief ?? (materialSeed?.kind === 'report' ? '根据所选资料撰写报告，区分事实、推断和建议，提供来源引用，先确认大纲再生成可编辑文档。' : ''))
  const [notice, setNotice] = useState('')
  const [focus, setFocus] = useState<GalleryFocus | null>(null)
  const gallery = useUpstreamGallery('open-design')
  const collections = gallery?.available ? gallery.gallery.collections : []
  const categories = galleryCategories(collections)
  const demos = useSkillDemos()
  const designDemos = demos === null ? [] : demos.demos.filter(demo => designExamples.some(example => example.skillName === demo.skill))
  const openDesignExample = designExamples.find(item => skillCommandName(item.skillName) === 'open-design') ?? null
  useEffect(() => {
    if (selectedExample !== null || seededExample === null) return
    setSelectedExample(seededExample)
    setBrief(`${seededExample.prompt} 参考「${seededExample.title}」的信息层级，但保持当前项目的品牌与内容。`)
    setNotice(`已从首页载入「${seededExample.title}」，可继续补充后发送。`)
  }, [seededExample?.skillName, selectedExample])
  const active = designFormats.find(item => item.id === format) ?? designFormats[0]
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (sendPending.current) return
    if (!creation.ready) { setNotice('请先选择可用项目和工作区。'); return }
    const skill = selectedExample ?? designExamples[0]
    if (skill === undefined && materialSeed?.kind !== 'report') {
      setNotice(runtime === null ? '正在同步设计技能，请稍后再试。' : '当前运行时没有可用的设计技能，请先同步技能目录。'); return
    }
    const target = creation.target, scopeKey = JSON.stringify({ target, materials }), lifetime = sendLifetime.current
    sendPending.current = true; setSending(true); setNotice('')
    try {
      const verified = materials?.sources.length ? await refreshCreativeMaterials(materials) : undefined
      if (lifetime !== sendLifetime.current) return
      if (JSON.stringify(creationRef.current) !== scopeKey) throw new Error('项目或工作区已变化，请核对后重新发送。')
      const intent = brief.trim() || active.prompt
      const task = materialSeed?.kind === 'report' ? `根据资料生成可编辑报告。${intent}` : `/${skillCommandName(skill!.skillName)} 创建${active.label}。${intent} 请遵循产物优先工作流。`
      const prompt = creativePrompt(task, target, verified)
      if (!await startCreativeConversation(prompt, target, verified, materialSeed?.kind === 'report' ? '资料报告' : active.label, bridge, creation.native.host)) throw new Error('原生会话尚未就绪，请先打开工作区。')
      onConversationStart()
    } catch (reason) { if (lifetime === sendLifetime.current) setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { sendPending.current = false; if (lifetime === sendLifetime.current) setSending(false) }
  }
  const useDemo = (demo: SkillDemo) => {
    const example = designExamples.find(item => item.skillName === demo.skill) ?? null
    setSelectedExample(example)
    setBrief(`参考「${demo.title}」这个原生示例的结构与视觉层级，${active.prompt} 保持当前项目的品牌与内容。`)
    setNotice(`已载入原生示例「${demo.title}」，可继续补充后发送。`)
  }
  const useGalleryPage = (collection: GalleryCollection, page: GalleryPage) => {
    setSelectedExample(openDesignExample)
    setBrief(`参考 OpenDesign 官方示例「${page.title}」（${collection.title}）：${page.description || collection.description} ${active.prompt} 保持当前项目的品牌与内容。`)
    setFocus(null)
    setNotice(`已载入 OpenDesign 示例「${page.title}」，可继续补充后发送。`)
  }
  const visibleCollections = category === '全部' ? collections : collections.filter(item => item.category === category)
  return <div className="lumo-studio-page lumo-creative-studio lumo-design-studio lumo-workspace-page">
    <WorkspaceHero surface="design" onClose={onConversationStart} statement="从一句想法开始，生成可继续编辑的设计方案。" description="选择产物类型和参考样例，再把创作意图发送到当前会话。">
      <div className={'lumo-workspace-status' + (bridge === null || runtime === null || designExamples.length === 0 ? ' degraded' : '')}><span>创作状态</span><b><i aria-hidden="true" />{bridge === null ? '等待会话' : runtime === null ? '同步技能目录' : designExamples.length ? '设计技能已就绪' : '暂无设计技能'}</b><dl><div><dt>技能</dt><dd>{designExamples.length}</dd></div><div><dt>官方示例</dt><dd>{collections.length}</dd></div><div><dt>当前类型</dt><dd>{active.label}</dd></div></dl><small>原生技能 /open-design</small></div>
    </WorkspaceHero>
    <section className="lumo-creation-section" aria-label="开放设计创作">
    <div className="lumo-studio-tabs" role="tablist" aria-label="开放设计产物类型">{designFormats.map(item => <button type="button" role="tab" aria-selected={item.id === format} aria-label={`选择开放设计类型：${item.label}`} key={item.id} className={item.id === format ? 'active' : ''} onClick={() => { setFormat(item.id); setNotice('') }}><i>{item.icon}</i>{item.label}</button>)}</div>
    <CreativeContextFields context={creation} materials={materials} onRemove={index => setMaterials(current => current ? { ...current, sources: current.sources.filter((_, at) => at !== index) } : undefined)} /><form className="lumo-studio-composer" onSubmit={submit}><fieldset disabled={sending} className="lumo-creative-fields">{selectedExample ? <span className="lumo-selected-example">{selectedExample.title}<button type="button" aria-label="移除设计样例" onClick={() => { setSelectedExample(null); setBrief('') }}>×</button></span> : null}<textarea aria-label="开放设计创作意图" rows={5} value={brief} onChange={event => setBrief(event.target.value)} placeholder="描述你想设计的产品、页面或流程" /><StudioComposerTools format={<><i>{active.icon}</i>{active.label}</>} command={selectedExample ? skillCommandName(selectedExample.skillName) : 'open-design'} submitLabel={materialSeed?.kind === 'report' ? '生成资料报告' : '发送到 OpenDesign'} busy={sending} disabled={!creation.ready} /></fieldset></form>
    {notice ? <div className="lumo-studio-notice" role="status">{notice}<button type="button" aria-label="关闭提示" onClick={() => setNotice('')}>×</button></div> : null}
    </section>
    <section className="lumo-inspiration" aria-label="OpenDesign 官方示例"><header><div><b>OpenDesign 完整示例</b><span>来自 open-design 仓库 README「演示」章节的真实产物截图，按原型 / 仪表盘 / 演示文稿 / 图片 / 视频分类；点开逐张查看，再送进创作意图</span></div>{gallery?.available ? <a href={gallery.gallery.source} target="_blank" rel="noreferrer noopener">上游原文 ↗</a> : null}</header>
      {gallery === null ? <p role="status">正在拉取 OpenDesign 示例…</p> : gallery.available ? <>
        <div className="lumo-studio-categories" aria-label="设计样例分类">{categories.map(item => <button type="button" key={item} className={category === item ? 'active' : ''} onClick={() => setCategory(item)}>{item}</button>)}</div>
        <div className="lumo-gallery-grid">{visibleCollections.flatMap(collection => collection.pages.map((_page, index) => <GalleryPageCard key={`${collection.id}:${String(index)}`} collection={collection} index={index} onOpen={(item, position) => setFocus({ collection: item, index: position })} />))}</div>
      </> : <Empty>OpenDesign 示例暂时不可用{gallery.error ? `：${gallery.error}` : ''}。可以直接描述意图发送，或使用下方本地示例。</Empty>}
    </section>
    {demos !== null && designDemos.length ? <section className="lumo-inspiration" aria-label="本地技能示例"><header><div><b>本地技能示例</b><span>已装配技能目录里自带的真实文件</span></div></header><div className="lumo-demo-grid">{designDemos.map(demo => <SkillDemoCard key={demo.id} demo={demo} label={localizedSkillName(demo.skill)} onPick={useDemo} />)}</div></section> : null}
    {focus === null ? null : <GalleryViewer focus={focus} useLabel="以此样例创建" onIndex={index => setFocus({ collection: focus.collection, index })} onClose={() => setFocus(null)} onUse={useGalleryPage} />}
  </div>
}

function presentationHashQuery(value: string): string | null {
  const match = value.match(/(?:^|\s)#([^\s#]*)$/u)
  return match?.[1] ?? null
}

export function PresentationSurface({ onConversationStart, bridge, takeCreativeSeed }: StudioProps) {
  const creation = useCreativeContext()
  const runtime = useRuntimeSkills()
  const presentationExamples = runtime === null ? [] : creativeExamples(runtime, 'presentation')
  const [seed] = useState(() => takeCreativeSeed('presentation'))
  const [materials, setMaterials] = useState<CreativeMaterials | undefined>(() => takeKnowledgeCreation('presentation'))
  const [sending, setSending] = useState(false)
  const sendPending = useRef(false)
  const sendLifetime = useRef(0)
  useEffect(() => () => { sendLifetime.current++ }, [])
  const creationRef = useRef({ target: creation.target, materials }); creationRef.current = { target: creation.target, materials }
  const seededExample = presentationExamples.find(example => example.skillName === seed?.skillName) ?? null
  const [draft, setDraft] = useState(seed?.openHash ? '#' : seed?.brief ?? '')
  const [focus, setFocus] = useState<GalleryFocus | null>(null)
  const [style, setStyle] = useState('全部')
  const gallery = useUpstreamGallery('ppt-master')
  const collections = gallery?.available ? gallery.gallery.collections : []
  const styles = galleryCategories(collections)
  const visibleCollections = style === '全部' ? collections : collections.filter(item => item.category === style)
  const [selected, setSelected] = useState<CreativeExample | null>(null)
  const [popup, setPopup] = useState(seed?.openHash === true)
  const [activeIndex, setActiveIndex] = useState(0)
  const [notice, setNotice] = useState('')
  const useGalleryDeck = (collection: GalleryCollection, page: GalleryPage) => {
    const example = presentationExamples[0] ?? null
    setSelected(example)
    const detail = draft.replace(/^#[^\s]+\s*/u, '').replace(/参考 PPT Master 官方示例「[^」]*」[^。]*。\s*/u, '').trim()
    setDraft(`${example === null ? '' : `#${example.title} `}参考 PPT Master 官方示例「${collection.title}」（${collection.category}，共 ${String(collection.pages.length)} 页，当前看的是「${page.title}」）：${collection.description}。${detail}`.trimEnd())
    setPopup(false)
    setFocus(null)
    setNotice(`已选择 PPT Master 示例「${collection.title}」，继续描述听众、时长和重点后发送。`)
  }
  useEffect(() => {
    if (selected !== null || seededExample === null) return
    setSelected(seededExample)
    setDraft(`#${seededExample.title} `)
  }, [seededExample?.skillName, selected])
  const query = presentationHashQuery(draft) ?? ''
  const matches = presentationExamples.filter(example => `${example.title}${example.description}`.includes(query))
  useEffect(() => { setActiveIndex(index => Math.min(index, Math.max(matches.length - 1, 0))) }, [matches.length])
  const changeDraft = (value: string) => {
    setDraft(value)
    const hash = presentationHashQuery(value)
    setPopup(hash !== null)
    if (!value.startsWith(`#${selected?.title ?? ''}`)) setSelected(null)
  }
  const choose = (example: CreativeExample | undefined) => {
    if (example === undefined) return
    setSelected(example)
    setDraft(`#${example.title} `)
    setPopup(false)
    setNotice(`已插入「${example.title}」样例，继续描述听众、时长和重点后发送。`)
  }
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (sendPending.current) return
    if (!creation.ready) { setNotice('请先选择可用项目和工作区。'); return }
    const example = selected ?? presentationExamples.find(item => draft.startsWith(`#${item.title}`)) ?? presentationExamples[0]
    if (example === undefined) {
      setNotice(runtime === null ? '正在同步演示技能，请稍后再试。' : '当前运行时没有可用的 PPT 技能，请先同步技能目录。'); return
    }
    const target = creation.target, scopeKey = JSON.stringify({ target, materials }), lifetime = sendLifetime.current
    sendPending.current = true; setSending(true); setNotice('')
    try {
      const verified = materials?.sources.length ? await refreshCreativeMaterials(materials) : undefined
      if (lifetime !== sendLifetime.current) return
      if (JSON.stringify(creationRef.current) !== scopeKey) throw new Error('项目或工作区已变化，请核对后重新发送。')
      const detail = draft.replace(/^#[^\s]+\s*/u, '').trim()
      const prompt = creativePrompt(`/${skillCommandName(example.skillName)} 使用「${example.title}」样例生成原生可编辑 PPTX。${example.seed}${detail ? ` 用户补充：${detail}` : ''} 请遵循 ppt-master 的内容确认、设计确认和生成审阅门禁。`, target, verified)
      if (!await startCreativeConversation(prompt, target, verified, '资料演示文稿', bridge, creation.native.host)) throw new Error('原生会话尚未就绪，请先打开工作区。')
      onConversationStart()
    } catch (reason) { if (lifetime === sendLifetime.current) setNotice(reason instanceof Error ? reason.message : String(reason)) }
    finally { sendPending.current = false; if (lifetime === sendLifetime.current) setSending(false) }
  }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (popup && event.key === 'ArrowDown') { event.preventDefault(); setActiveIndex(index => matches.length ? (index + 1) % matches.length : 0) }
    else if (popup && event.key === 'ArrowUp') { event.preventDefault(); setActiveIndex(index => matches.length ? (index - 1 + matches.length) % matches.length : 0) }
    else if (popup && event.key === 'Enter') { event.preventDefault(); choose(matches[activeIndex]) }
    else if (popup && event.key === 'Escape') { event.preventDefault(); setPopup(false) }
    else if (!popup && event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit() }
  }
  return <div className="lumo-studio-page lumo-creative-studio lumo-presentation-studio lumo-workspace-page">
    <WorkspaceHero surface="presentation" onClose={onConversationStart} statement="先选故事结构，再和 AI 一起完成整套演示。" description="选一个样例，补充听众和时长，再发送到当前会话。">
      <div className={'lumo-workspace-status' + (bridge === null ? ' degraded' : '')}><span>创作状态</span><b><i aria-hidden="true" />{bridge === null ? '等待会话' : '会话已就绪'}</b><dl><div><dt>技能样例</dt><dd>{presentationExamples.length}</dd></div><div><dt>官方示例</dt><dd>{collections.length}</dd></div><div><dt>已选择</dt><dd>{selected ? '1' : '0'}</dd></div></dl><small>原生技能 /ppt-master</small></div>
    </WorkspaceHero>
    <ol className="lumo-presentation-steps"><li className="active"><i>1</i>选择样例</li><li><i>2</i>对话完善</li><li><i>3</i>生成文稿</li></ol>
    <div className="lumo-presentation-layout"><main><section className="lumo-creation-section" aria-label="演示文稿创作"><div className="lumo-assistant-prompt"><Glyph surface="skills" /><p>告诉我这次演示的主题、听众和预计时长。你也可以输入 <b>#</b> 从样例开始。</p></div><div className={`lumo-presentation-composer-wrap ${popup ? 'popup-open' : ''}`}>
      {popup ? <section className="lumo-example-popup" role="dialog" aria-label="选择演示样例"><header><b># 选择演示样例</b><span>{query ? `筛选：${query}` : '输入样例名可筛选'}</span></header><div>{matches.map((example, index) => <button type="button" key={example.id} className={activeIndex === index ? 'active' : ''} onMouseEnter={() => setActiveIndex(index)} onClick={() => choose(example)}><i className={example.className} /><span><b>{example.title}</b><small>{example.description}</small></span></button>)}</div><footer>↑↓ 选择 · Enter 插入 · Esc 关闭</footer></section> : null}
      <CreativeContextFields context={creation} materials={materials} onRemove={index => setMaterials(current => current ? { ...current, sources: current.sources.filter((_, at) => at !== index) } : undefined)} /><form className="lumo-presentation-composer" onSubmit={submit}><fieldset disabled={sending} className="lumo-creative-fields">{selected ? <span className="lumo-selected-example">#{selected.title}<button type="button" aria-label="移除演示样例" onClick={() => { setSelected(null); setDraft('') }}>×</button></span> : null}<textarea autoFocus aria-label="PPT 对话输入" rows={5} value={draft} onChange={event => changeDraft(event.target.value)} onKeyDown={onKeyDown} placeholder="输入 # 选择样例，然后继续描述听众、时长和重点" /><StudioComposerTools format={<>▤ 演示文稿</>} command={selected ? skillCommandName(selected.skillName) : 'ppt-master'} submitLabel="发送到 PPT Master" busy={sending} disabled={!creation.ready} /></fieldset></form>
    </div>{notice ? <div className="lumo-studio-notice" role="status">{notice}<button type="button" aria-label="关闭提示" onClick={() => setNotice('')}>×</button></div> : null}</section>
    <section className="lumo-inspiration" aria-label="PPT Master 官方示例"><header><div><b>PPT Master 完整示例</b><span>来自 ppt-master 示例站的真实生成结果，每个示例都能逐页翻看全部幻灯片并下载 PPTX</span></div>{gallery?.available ? <a href={gallery.gallery.source} target="_blank" rel="noreferrer noopener">示例站 ↗</a> : null}</header>
      {gallery === null ? <p role="status">正在拉取 PPT Master 示例…</p> : gallery.available ? <>
        <div className="lumo-studio-categories" aria-label="演示风格筛选">{styles.map(item => <button type="button" key={item} className={style === item ? 'active' : ''} onClick={() => setStyle(item)}>{item}</button>)}</div>
        <div className="lumo-gallery-grid">{visibleCollections.map(collection => <GalleryCollectionCard key={collection.id} collection={collection} onOpen={(item, index) => setFocus({ collection: item, index })} />)}</div>
      </> : <Empty>PPT Master 示例暂时不可用{gallery.error ? `：${gallery.error}` : ''}；仍可用 # 选择本地样例生成。</Empty>}
    </section></main></div>
    {focus === null ? null : <GalleryViewer focus={focus} useLabel="用这个样例生成" onIndex={index => setFocus({ collection: focus.collection, index })} onClose={() => setFocus(null)} onUse={useGalleryDeck} />}
  </div>
}
