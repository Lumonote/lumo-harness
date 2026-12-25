import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
// ctx.slots 的 Context 增强随上游 be531688f3（移除 Runtime）搬到了 ui-renderer。
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import './workbench-styles.ts'
import { OrganizationManagement } from './organization-management.tsx'
import type { CreativeSeed } from './creative-surfaces.tsx'
import { lazySurface } from './lazy-surface.tsx'
import { SidebarNavigation } from './sidebar-navigation.tsx'
import { installNativeWorkbench } from './native-workbench.tsx'
import { installAgentProjectServices, type AgentProjectServices } from './agent-project-picker.tsx'
import { installEnvironmentConnection, type EnvironmentConnection } from './environment-connection.ts'
import { EnvironmentEntry } from './environment-panel.tsx'
import type { Surface, DeploymentState } from './surface-types.ts'
import { ApiError, api } from './api.ts'
import { surfaceMeta, availableSurfaces, navigationSurfaces, OPEN_EVENT, TASK_SOURCES_EVENT, CLOSE_EVENT, querySurface, setQuerySurface, openSurface, allowWorkbenchNavigation } from './surface-navigation.ts'
import { Glyph, WorkbenchRail, ClickSpark, Empty } from './surface-shell.tsx'
import { useFocusTrap } from './focus-trap.ts'
import { SettingsManagement } from './settings-management.tsx'
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { getThemeRegistryState, LUMO_DEFAULT_THEME, LUMO_THEME_IDENTITY, installLumoThemes, subscribeThemeRegistry, type LumoThemeId, type ThemeRegistryState } from './themes.ts'
import { resolveSidebarIdentity, type SidebarIdentity } from './sidebar-identity.ts'
import { DashboardSheet } from './project-dashboard.tsx'
import { installDesktopPetBridge, registerDesktopPetSurface, type DesktopPetServices } from './desktop-pet.ts'
import { DesktopPetTasks } from './desktop-pet-tasks.tsx'
import { installComputerUseServices, type ComputerUseClientServices } from './computer-use-services.ts'
import { installAnchoredOverlayFallback } from './anchored-overlays.ts'
import { OpenDesignDock, useNativeConversationBridge } from './conversation-dock.tsx'
import { SkillsSurface } from './skills-surface.tsx'
import { SkillHubSurface, installHostModelResolver } from './skillhub-surface.tsx'
import { ConnectorsSurface } from './connectors-surface.tsx'
import { OperationsSurface, handOffDelegationGoal, hasDelegationGoal } from './operations-surface.tsx'

const RoleRoomSurface = lazySurface(() => import('./role-room-surface.tsx').then(m => m.RoleRoomSurface))
const ComputerUsePanel = lazySurface(() => import('./computer-use-panel.tsx').then(m => m.ComputerUsePanel))
const AccountSurface = lazySurface(() => import('./account-surface.tsx').then(m => m.AccountSurface))
const MarketSurface = lazySurface(() => import('./market-surface.tsx').then(m => m.MarketSurface))
const CollaborationSurface = lazySurface(() => import('./collaboration-surface.tsx').then(m => m.CollaborationSurface))
const PresentationSurface = lazySurface(() => import('./creative-surfaces.tsx').then(m => m.PresentationSurface))
const OpenDesignSurface = lazySurface(() => import('./creative-surfaces.tsx').then(m => m.OpenDesignSurface))
const KnowledgeSurface = lazySurface(() => import('./knowledge-surface.tsx').then(m => m.KnowledgeSurface))

export { DashboardSheet, KnowledgeSurface, OrganizationManagement }

// A desktop WebView can evaluate more than one copy of this bundle while the
// native shell is recovering from a loader replay. Keep the root-scoped mount
// ledger on globalThis so separate bundle instances still share it.
const LUMO_CLIENT_ROOTS = Symbol.for('@lumo/dsh-platform-ui/client-roots')

function activeClientRoots(): WeakSet<object> {
  const shared = globalThis as typeof globalThis & { [LUMO_CLIENT_ROOTS]?: WeakSet<object> }
  return shared[LUMO_CLIENT_ROOTS] ??= new WeakSet<object>()
}

type OverlayProps = PropsRuntime<'shell.overlay'>

/**
 * 侧边栏底部的登录态。四种结局必须分开，不能都渲染成一句「未登录」：
 *
 * - `signed-in` —— 有会话，显示名 + realm/角色，点开用户中心（退出登录在那里）；
 * - `anonymous` —— **这个部署有会话鉴权，而当前浏览器没有会话**（`/auth/account` 回 401）。
 *   显示「未登录」，点击去登录页；
 * - `unavailable` —— 404 / 网络失败 / 单机版根本没挂 auth 代理。那种装配里没有「登录」
 *   这回事，摆一个「未登录」是在陈述一个不存在的问题，所以**什么都不渲染**；
 * - `loading` —— 一次请求那么长的空窗。同样不渲染：用骨架屏去填它只会让侧边栏先闪一下。
 *
 * 三条映射规则本身在 `sidebar-identity.ts`（纯函数，node 环境的 spec 钉得住），
 * 这里只负责发请求、把结局交给它、并把结论画出来。
 */
type SidebarIdentityState = SidebarIdentity | { state: 'loading' }

async function readSidebarIdentity(): Promise<SidebarIdentityState> {
  try {
    const body = await api<unknown>('/auth/account', { headers: { 'X-Lumo-Auth-Request': '1' } })
    return resolveSidebarIdentity({ ok: true, body })
  } catch (reason) {
    return resolveSidebarIdentity({ ok: false, status: reason instanceof ApiError ? reason.status : undefined })
  }
}

/**
 * 侧边栏底部的登录态。挂在 `sidebar.footer.action` 槽上——外壳把 footer 动作排在「设置」
 * 之上、两种栏宽都渲染。不塞进 `sidebar.navigation`：那个槽装的是工作区入口，身份不是工作区。
 */
function SidebarIdentityChip({ wide }: { wide: boolean }) {
  const [identity, setIdentity] = useState<SidebarIdentityState>({ state: 'loading' })
  useEffect(() => {
    let active = true
    void readSidebarIdentity().then(next => { if (active) setIdentity(next) })
    return () => { active = false }
  }, [])
  if (identity.state === 'loading' || identity.state === 'unavailable') return null
  if (identity.state === 'anonymous') {
    return <button type="button" className="lumo-sidebar-identity anonymous" aria-label="未登录，前往登录" onClick={() => location.assign('/auth/login')}>
      <span className="lumo-sidebar-identity-mark" aria-hidden="true"><Glyph surface="account" /></span>
      {wide ? <span className="lumo-sidebar-identity-text"><b>未登录</b><small>点击前往登录</small></span> : null}
    </button>
  }
  const label = identity.facts === '' ? identity.name : `${identity.name}（${identity.facts}）`
  return <button type="button" className="lumo-sidebar-identity" aria-label={`当前登录身份：${label}，打开用户中心`} onClick={() => openSurface('account')}>
    {/* 首字母字位而不是头像图：这一列里没有真实头像可用，而一个画出来的占位头像
        会被读成「有头像只是没加载出来」。字位说的是「这是一个人」。 */}
    <span className="lumo-sidebar-identity-mark" aria-hidden="true">{identity.name.slice(0, 1)}</span>
    {wide ? <span className="lumo-sidebar-identity-text">
      <b>{identity.name}</b>
      <small>{identity.facts === '' ? '已登录' : identity.facts}</small>
    </span> : null}
  </button>
}

/** Lumo 创作命令：在原生 `/` 菜单里登记，回车后打开对应工作台，命令后的文字作为创作意图。 */
const lumoCreativeCommands = [
  { name: 'design', label: '开放设计', description: '打开开放设计工作台，用原生 open-design 技能生成设计产物', kind: 'design' as const },
  { name: 'ppt', label: 'PPT 生成', description: '打开 PPT 生成工作台，用原生 ppt-master 模板生成演示文稿', kind: 'presentation' as const },
] as const

let creativeSeed: CreativeSeed | null = null

function openCreativeSurface(seed: CreativeSeed): void {
  creativeSeed = seed
  openSurface(seed.kind === 'design' ? 'design' : 'presentation')
}

function takeCreativeSeed<T extends CreativeSeed['kind']>(kind: T): Extract<CreativeSeed, { kind: T }> | null {
  if (creativeSeed?.kind !== kind) return null
  const seed = creativeSeed as Extract<CreativeSeed, { kind: T }>
  creativeSeed = null
  return seed
}

// aria-modal alone does not retain keyboard focus. The command palette is a
// nested modal, so its own trap temporarily supersedes the workbench trap.
function CommandPalette({ open, surface, available, select, close }: { open: boolean; surface: Surface; available: Surface[]; select: (surface: Surface) => void; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const matches = available.filter(item => `${surfaceMeta[item].label} ${surfaceMeta[item].eyebrow}`.toLowerCase().includes(query.trim().toLowerCase()))
  useEffect(() => { if (open) setQuery('') }, [open])
  useEffect(() => { setActiveIndex(index => Math.min(index, Math.max(matches.length - 1, 0))) }, [matches.length])
  useFocusTrap(ref, open)
  if (!open) return null
  const choose = (item: Surface | undefined) => { if (item === undefined) return; select(item); close() }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); setActiveIndex(index => matches.length ? (index + 1) % matches.length : 0) }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setActiveIndex(index => matches.length ? (index - 1 + matches.length) % matches.length : 0) }
    else if (event.key === 'Enter') { event.preventDefault(); choose(matches[activeIndex]) }
  }
  return <div ref={ref} className="lumo-command-layer" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) close() }}><section className="lumo-command" role="dialog" aria-modal="true" aria-label="Lumo 工作区菜单"><header><div><span className="lumo-eyebrow">快速跳转</span><b>跳转到工作区</b></div><kbd>ESC</kbd></header><label className="lumo-command-search"><span>⌘</span><input autoFocus value={query} onChange={event => setQuery(event.target.value)} onKeyDown={onKeyDown} placeholder="搜索工作区" aria-label="搜索工作区" /></label><div className="lumo-command-list">{matches.length ? matches.map((item, index) => <button type="button" key={item} className={surface === item || activeIndex === index ? 'active' : ''} onClick={() => choose(item)}><Glyph surface={item} /><span><b>{surfaceMeta[item].label}</b><small>{surfaceMeta[item].description}</small></span></button>) : <Empty>没有匹配的工作区。</Empty>}</div><footer><span>↑↓ 选择</span><span>Enter 打开</span><span>Esc 关闭</span></footer></section></div>
}

function useThemeRegistry(): ThemeRegistryState {
  return useSyncExternalStore(subscribeThemeRegistry, getThemeRegistryState, getThemeRegistryState)
}

/** 当前主题名对应的视觉身份（surface / emphasis / effects），供 Workbench 根元素以
 * data-* 暴露给 CSS 做按主题分支。活动主题变化时重读身份并触发重渲染；第三方皮肤
 * （如 dsh-dream-skin）未登记视觉身份时回退到默认身份。 */
function useActiveThemeIdentity(): { surface: string; emphasis: string; effects: string } {
  const { activeId } = useThemeRegistry()
  const identity = LUMO_THEME_IDENTITY[activeId as LumoThemeId] ?? LUMO_THEME_IDENTITY[LUMO_DEFAULT_THEME]
  return { surface: identity.surface, emphasis: identity.emphasis, effects: identity.effects }
}

function WorkbenchNavigation({ wide }: { wide: boolean }) {
  const bridge = useNativeConversationBridge()
  return <SidebarNavigation wide={wide} bridge={bridge} />
}

function NativeExpertSkills({ onClose }: { onClose: () => void }) {
  const identity = useActiveThemeIdentity()
  return <section className="lumo-workbench lumo-native-workbench" data-lumo-surface={identity.surface} data-lumo-emphasis={identity.emphasis} data-lumo-effects={identity.effects} data-lumo-view="skillhub" aria-label="专家与技能">
    <div className="lumo-workbench-main"><main><SkillHubSurface onClose={onClose} /></main></div>
  </section>
}

function Workbench({ surface, close, select, commandOpen, toggleCommand }: { surface: Surface; close: () => void; select: (surface: Surface) => void; commandOpen: boolean; toggleCommand: () => void }) {
  const ref = useRef<HTMLElement>(null)
  const meta = surfaceMeta[surface]
  const bridge = useNativeConversationBridge()
  const identity = useActiveThemeIdentity()
  const [localMode, setLocalMode] = useState(false)
  useEffect(() => {
    void api<{ deployment: DeploymentState }>('/lumo/api/overview')
      .then(data => setLocalMode(data.deployment.mode === 'local'))
      .catch(() => setLocalMode(false))
  }, [])
  const primaryNavigation = navigationSurfaces(localMode)
  const available = availableSurfaces(localMode).filter(item => item !== 'operations')
  useFocusTrap(ref, !commandOpen)
  // 各工作区共用同一只滚动容器。若不在切换时归零，从长页面（尤其协作空间、项目）
  // 进入另一页会直接落到页面中段，连标题、事实摘要和返回入口都看不到。
  useEffect(() => {
    const main = ref.current?.querySelector<HTMLElement>(':scope > .lumo-workbench-main > main')
    if (main !== undefined && main !== null) main.scrollTop = 0
  }, [surface])
  return <div className="lumo-backdrop"><section ref={ref} tabIndex={-1} className="lumo-workbench" data-lumo-surface={identity.surface} data-lumo-emphasis={identity.emphasis} data-lumo-effects={identity.effects} data-lumo-view={surface} role="dialog" aria-modal="true" aria-label={`${meta.label}工作台`}>
    <WorkbenchRail surface={surface} available={primaryNavigation} select={select} />
    <div className="lumo-workbench-main"><header className="lumo-workbench-header"><div className="lumo-header-location"><span>Lumo 工作台</span><i>›</i><b>{meta.label}</b><small>{meta.eyebrow}</small></div></header><main>{surface === 'agents' ? <RoleRoomSurface onClose={close} /> : surface === 'computer' ? <ComputerUsePanel onClose={close} /> : surface === 'collaboration' ? <CollaborationSurface onClose={close} bridge={bridge} handOffDelegationGoal={handOffDelegationGoal} /> : surface === 'knowledge' ? <KnowledgeSurface onClose={close} /> : surface === 'skills' ? <SkillsSurface onClose={close} /> : surface === 'connectors' ? <ConnectorsSurface onClose={close} /> : surface === 'design' ? <OpenDesignSurface onConversationStart={close} bridge={bridge} takeCreativeSeed={takeCreativeSeed} /> : surface === 'presentation' ? <PresentationSurface onConversationStart={close} bridge={bridge} takeCreativeSeed={takeCreativeSeed} /> : surface === 'market' || surface === 'operations' ? <MarketSurface onClose={close} initialArea={surface === 'operations' ? (hasDelegationGoal() ? 'delivery' : 'projects') : undefined} renderOperations={(area, setArea) => <OperationsSurface area={area} setArea={setArea} />} renderSurface={target => target === 'skills' ? <SkillsSurface onClose={close} /> : target === 'connectors' ? <ConnectorsSurface onClose={close} /> : target === 'skillhub' ? <SkillHubSurface onClose={close} /> : target === 'agents' ? <RoleRoomSurface onClose={close} /> : <AccountSurface onClose={close} />} /> : surface === 'skillhub' ? <SkillHubSurface onClose={close} /> : <AccountSurface onClose={close} />}</main><footer className="lumo-workbench-footer"><span>在对话中输入 /design 或 /ppt，开始创作</span><span>Esc 返回对话</span></footer></div>
    <CommandPalette open={commandOpen} surface={surface} available={available} select={select} close={toggleCommand} />
  </section></div>
}

export function LumoOverlay(_props: OverlayProps) {
  // The native DSH conversation owns the main screen. Lumo's project controls
  // and OpenDesign dock are injected into that live composer; this overlay is
  // now an on-demand operations workbench rather than a full-screen takeover.
  const [surface, setSurface] = useState<Surface | null>(() => querySurface())
  const [commandOpen, setCommandOpen] = useState(false)
  const [desktopTasks, setDesktopTasks] = useState<false | 'local' | 'sources'>(false)
  const openerRef = useRef<HTMLElement | null>(null)
  const openedRef = useRef(surface !== null)
  const captureOpener = () => {
    if (openedRef.current) return
    const active = document.activeElement
    openerRef.current = active instanceof HTMLElement ? active : null
    openedRef.current = true
  }
  useEffect(() => {
    if (surface !== null || desktopTasks) return
    if (openedRef.current && openerRef.current?.isConnected) openerRef.current.focus()
    openerRef.current = null
    openedRef.current = false
  }, [surface, desktopTasks])
  useEffect(() => {
    const open = (event: Event) => { if (!allowWorkbenchNavigation()) { event.preventDefault(); return }; const next = (event as CustomEvent<Surface>).detail; captureOpener(); setDesktopTasks(false); setSurface(next); setQuerySurface(next) }
    const closeWorkbench = (event?: Event) => { if (!allowWorkbenchNavigation()) { event?.preventDefault(); return }; setDesktopTasks(false); setSurface(null); setQuerySurface(null) }
    const key = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        captureOpener()
        setDesktopTasks(false)
        setSurface(current => current ?? 'knowledge')
        setCommandOpen(current => !current)
      } else if (event.key === 'Escape') { if (commandOpen) setCommandOpen(false); else closeWorkbench() }
    }
    window.addEventListener(OPEN_EVENT, open); window.addEventListener(CLOSE_EVENT, closeWorkbench); window.addEventListener('keydown', key)
    const openSources = () => {
      if (!allowWorkbenchNavigation()) return
      captureOpener(); setCommandOpen(false); setDesktopTasks('sources')
    }
    window.addEventListener(TASK_SOURCES_EVENT, openSources)
    const stopPetSurface = registerDesktopPetSurface(window, target => {
      if (!window.dispatchEvent(new CustomEvent(CLOSE_EVENT, { cancelable: true }))) return
      if (target === 'tasks') { captureOpener(); setCommandOpen(false); setDesktopTasks('local') }
    })
    return () => { stopPetSurface(); window.removeEventListener(TASK_SOURCES_EVENT, openSources); window.removeEventListener(OPEN_EVENT, open); window.removeEventListener(CLOSE_EVENT, closeWorkbench); window.removeEventListener('keydown', key) }
  }, [commandOpen])
  const close = () => { if (allowWorkbenchNavigation()) { setSurface(null); setQuerySurface(null) } }
  const select = (next: Surface) => { if (allowWorkbenchNavigation()) { setSurface(next); setQuerySurface(next) } }
  const toggleCommand = () => setCommandOpen(current => !current)
  return <ClickSpark>{desktopTasks ? <DesktopPetTasks key={desktopTasks} initialSources={desktopTasks === 'sources'} onClose={() => window.dispatchEvent(new CustomEvent(CLOSE_EVENT))} /> : surface === null ? null : <Workbench surface={surface} close={close} select={select} commandOpen={commandOpen} toggleCommand={toggleCommand} />}</ClickSpark>
}

/** 原生 `/` 触发源的最小结构投影；同样不把 ui-input-trigger 的源码项目拉进本包。 */
interface LumoCommandClaim { token: string; hint?: string; submit(args: string): Promise<{ kind: 'success' | 'error'; text?: string }> }
type LumoPickOutcome = { claim: LumoCommandClaim } | undefined
interface LumoInputTriggerSource {
  trigger: '/'
  name: string
  order?: number
  candidates(session: unknown, req: { query: string }): Promise<ReadonlyArray<{ name: string; description?: string }>>
  onPick(pick: { candidate: { name: string } }): LumoPickOutcome
  matchEnter(session: unknown, line: string): Promise<LumoPickOutcome>
}
interface LumoInputTriggerService { registerSource(source: LumoInputTriggerSource): () => void }

function creativeCommandClaim(name: string): LumoCommandClaim | undefined {
  const command = lumoCreativeCommands.find(item => item.name === name)
  if (command === undefined) return undefined
  return {
    token: `/${command.name}`,
    hint: `${command.label} · 可附上创作意图后回车`,
    submit: async (args: string) => {
      openCreativeSurface({ kind: command.kind, brief: args.trim() })
      return { kind: 'success' }
    },
  }
}

export const lumoCreativeCommandSource: LumoInputTriggerSource = {
  trigger: '/',
  name: 'lumo',
  order: 1,
  async candidates(_session, { query }) {
    return lumoCreativeCommands.filter(item => item.name.startsWith(query)).map(item => ({ name: item.name, description: `${item.label} · ${item.description}` }))
  },
  onPick({ candidate }) {
    const claim = creativeCommandClaim(candidate.name)
    return claim === undefined ? undefined : { claim }
  },
  async matchEnter(_session, line) {
    const match = line.trim().match(/^\/([a-z-]+)(?:\s|$)/u)
    const claim = match === null ? undefined : creativeCommandClaim(match[1]!)
    return claim === undefined ? undefined : { claim }
  },
}

export const inject = ['slots', 'theme']
export function apply(ctx: ClientContext): void {
  // Cordis rc.12 exposes Context.root as a global symbol. Looking up the old
  // string property throws before any menus or themes can be registered.
  // Older runtimes without this symbol can still deduplicate a replay on ctx.
  const root = Reflect.get(ctx, Symbol.for('cordis.root')) ?? ctx
  const roots = activeClientRoots()
  if (roots.has(root)) return
  roots.add(root)
  ctx.effect(() => () => { roots.delete(root) }, 'lumo-ui: singleton client mount')
  if (typeof window !== 'undefined') ctx.effect(() => installAnchoredOverlayFallback(window), 'lumo-ui: CSS anchor compatibility')
  ctx.inject(['connection'], scope => {
    scope.effect(() => installEnvironmentConnection(scope.get('connection') as unknown as EnvironmentConnection), 'lumo-ui: native connection state')
  })
  ctx.inject(['workspaces', 'uiWorkspace'], projectCtx => {
    projectCtx.effect(() => installAgentProjectServices({ workspaces: projectCtx.get('workspaces'), uiWorkspace: projectCtx.get('uiWorkspace') } as AgentProjectServices), 'lumo-ui: agent project selection')
  })
  if (typeof window !== 'undefined' && (window as Window & { __LUMO_DESKTOP__?: boolean }).__LUMO_DESKTOP__ === true) {
    ctx.inject(['sessions', 'workspaces', 'conversation', 'uiWorkspace', 'layout'], (desktopCtx) => {
      const services = Object.fromEntries(['sessions', 'workspaces', 'conversation', 'uiWorkspace', 'layout'].map(name => [name, desktopCtx.get(name)]))
      if (Object.values(services).some(service => service === undefined)) return
      // Read the optional public upload service when it appears; text sending
      // remains available while an attachment provider is still loading.
      Object.defineProperty(services, 'fileUpload', { get: () => desktopCtx.get('fileUpload') })

      // Wait for workspaces and sessions to reach 'ready' phase before installing the bridge.
      // Desktop pet operations require these services to be fully initialized to list workspaces
      // and route messages to sessions.
      desktopCtx.effect(() => {
        const checkAndInstall = (): (() => void) => {
          const ws = services.workspaces.list.getSnapshot()
          const sess = services.sessions.list.getSnapshot()

          if (ws.phase === 'ready' && sess.phase === 'ready') {
            return installDesktopPetBridge(window, services as unknown as DesktopPetServices)
          }

          // Subscribe to both services and install once both are ready
          const unsubscribers: Array<(() => void) | undefined> = []

          const tryInstall = (): void => {
            const ws = services.workspaces.list.getSnapshot()
            const sess = services.sessions.list.getSnapshot()
            if (ws.phase === 'ready' && sess.phase === 'ready') {
              unsubscribers.forEach(unsub => unsub?.())
              const dispose = installDesktopPetBridge(window, services as unknown as DesktopPetServices)
              // Replace the subscription cleanup with the bridge disposal
              unsubscribers.length = 0
              unsubscribers.push(dispose)
            }
          }

          if (services.workspaces.list.subscribe) {
            unsubscribers.push(services.workspaces.list.subscribe(tryInstall))
          }
          if (services.sessions.list.subscribe) {
            unsubscribers.push(services.sessions.list.subscribe(tryInstall))
          }

          return () => { unsubscribers.forEach(unsub => unsub?.()) }
        }

        return checkAndInstall()
      }, 'lumo-ui: desktop pet messaging')
    })
  }
  if (typeof window !== 'undefined') ctx.inject(['sessions', 'layout'], (computerCtx) => {
    const sessions = computerCtx.get('sessions')
    const layout = computerCtx.get('layout')
    if (sessions === undefined || layout === undefined) return
    computerCtx.effect(() => installComputerUseServices(window, { sessions, layout } as unknown as ComputerUseClientServices), 'lumo-ui: current conversation computer controls')
  })
  installLumoThemes(ctx)
  installNativeWorkbench(ctx, WorkbenchNavigation, NativeExpertSkills)
  // 通过公开品牌槽统一展开和收起状态的名称与图标。
  ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register(
    { name: 'sidebar.brand.mark' },
    ({ size }: { size: number }) => <img src="/branding/logo.png" width={size} height={size} alt="" />,
  ))
  ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register(
    { name: 'sidebar.brand.name' },
    () => <span className="lumo-sidebar-brand-name">Lumo</span>,
  ))
  // 侧边栏底部的登录态。用外壳公开的 `sidebar.footer.action` 槽（list、两种栏宽都渲染、
  // 排在「设置」之上），而不是挤进 `sidebar.navigation` —— 那个槽是工作区入口的座位。
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register(
    { name: 'sidebar.footer.action', id: 'lumo-identity', order: 1000, label: '登录身份' },
    SidebarIdentityChip,
  ))
  ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'lumo-management', label: '管理工作台', order: 80 }, SettingsManagement))
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({ name: 'sidebar.footer.action', id: 'lumo-environment', order: 990, label: '环境与连接' }, EnvironmentEntry))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'lumo-platform', order: 100 }, LumoOverlay))

  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register(
    { name: 'conversation.input.dock', id: 'lumo-native-skill-bridge', order: 20, label: 'Lumo 原生技能桥' },
    OpenDesignDock,
  ))
  // 创作入口收进原生 `/` 命令菜单：inputTriggers 由上游 ui-input-trigger 提供，
  // 用 ctx.inject 等它就绪，避免和它的装配顺序耦合。
  ctx.inject(['inputTriggers'], (triggerCtx) => {
    const inputTriggers = triggerCtx.get('inputTriggers') as LumoInputTriggerService | undefined
    if (inputTriggers === undefined) return
    triggerCtx.effect(() => inputTriggers.registerSource(lumoCreativeCommandSource), 'lumo-ui: creative slash commands')
  })
  installHostModelResolver(ctx)
}
