import { useEffect, useRef, useState } from 'react'
import { WorkbenchGuide } from './workbench-guide.tsx'
import type { NativeConversationBridge } from './conversation-bridge.ts'
import { DailyBrief } from './daily-brief.tsx'
import { api } from './api.ts'
import { selectCurrentProject, useCurrentProjectId } from './project-selection.ts'
import type { DeploymentState, Surface } from './surface-types.ts'
import { navigationSurfaces, querySurface, openSurface, surfaceMeta, OPEN_EVENT, CLOSE_EVENT } from './surface-navigation.ts'
import { Glyph } from './surface-shell.tsx'
import { openOperationsTarget, PROJECTS_CHANGED_EVENT } from './operations-navigation.ts'

interface OverviewProject { id: string; name: string; status?: string }

/** 项目状态的显示名。集中一处：触发器和列表项用同一个函数，两处不会说出不同的状态。 */
function projectStatusLabel(status: string | undefined): string {
  if (status === 'active') return '活跃'
  if (status === 'archived') return '已归档'
  return status ?? '未声明状态'
}

export function SidebarNavigation({ wide, bridge = null }: { wide: boolean; bridge?: NativeConversationBridge | null }) {
  const projectTriggerRef = useRef<HTMLButtonElement>(null)
  const projectSwitcherRef = useRef<HTMLDivElement>(null)
  const projectMenuRef = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState<Surface | null>(() => querySurface())
  const [projectMenuOpen, setProjectMenuOpen] = useState(false)
  const [projects, setProjects] = useState<OverviewProject[]>([])
  const currentProjectId = useCurrentProjectId()
  // 本地桌面只展示有本地运行时能力的工作区。overview 返回前按服务端菜单渲染。
  const [ready,setReady]=useState(false)
  const [localMode, setLocalMode] = useState(false)

  useEffect(() => {
    let generation = 0
    let active = true
    const load = () => {
      const reading = ++generation
      void api<{ projects: OverviewProject[]; deployment: DeploymentState }>('/lumo/api/overview')
      .then(data => {
        if (!active || reading !== generation) return
        setProjects(data.projects)
        setReady(data.deployment.clusterReady===true)
        setLocalMode(data.deployment.mode === 'local')
        const current = localStorage.getItem('lumo:currentProjectId') ?? ''
        selectCurrentProject(data.projects.some(project => project.id === current) ? current : data.projects.find(project => project.status !== 'archived')?.id ?? '')
      })
      .catch(() => { if (active && reading === generation) {setProjects([]);setReady(false)} })
    }
    load()
    window.addEventListener(PROJECTS_CHANGED_EVENT, load)
    return () => { active = false; generation++; window.removeEventListener(PROJECTS_CHANGED_EVENT, load) }
  }, [])
  
  const currentProject = projects.find(p => p.id === currentProjectId) ?? projects[0]
  const selectProject = (id: string) => {
    selectCurrentProject(id)
    setProjectMenuOpen(false)
    // 选完把焦点还给触发器。不还的话焦点会掉到 body 上，键盘用户下一次 Tab 要从
    // 文档开头重新走过来——而他才刚用完这个按钮。
    projectTriggerRef.current?.focus()
    openOperationsTarget({ kind: 'project', id })
  }
  // 打开项目菜单时：接管焦点，并支持上下选择 / Home / End / Esc / 点到别处关闭。
  // 这几条不是加分项：这个浮层盖住的正是下面那几行导航入口，而它先前**只能**靠再点一次
  // 触发器关掉——先用鼠标点开、再用键盘，就是一条死路。
  useEffect(() => {
    if (!projectMenuOpen) return
    const items = (): HTMLElement[] => [...(projectMenuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]
    // 先落到**当前项目**那一项，而不是第一项：多数时候人打开它只是想确认自己在哪儿。
    const current = items().find(item => item.getAttribute('aria-current') === 'true')
    ;(current ?? items()[0])?.focus()
    const onPointerDown = (event: MouseEvent) => {
      if (projectSwitcherRef.current?.contains(event.target as Node) === true) return
      setProjectMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setProjectMenuOpen(false)
        projectTriggerRef.current?.focus()
        return
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      const list = items()
      if (list.length === 0) return
      event.preventDefault()
      const index = list.indexOf(document.activeElement as HTMLElement)
      const next = event.key === 'Home' ? 0
        : event.key === 'End' ? list.length - 1
          : index < 0 ? (event.key === 'ArrowUp' ? list.length - 1 : 0)
            : event.key === 'ArrowDown' ? (index + 1) % list.length
              : (index - 1 + list.length) % list.length
      list[next]?.focus()
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [projectMenuOpen])
  useEffect(() => {
    const open = (event: Event) => setActive((event as CustomEvent<Surface>).detail)
    const close = () => setActive(null)
    window.addEventListener(OPEN_EVENT, open)
    window.addEventListener(CLOSE_EVENT, close)
    return () => { window.removeEventListener(OPEN_EVENT, open); window.removeEventListener(CLOSE_EVENT, close) }
  }, [])
  const visibleSurfaces = navigationSurfaces(localMode)
  return <nav className={`lumo-sidebar-navigation ${wide ? 'wide' : 'rail'}`} aria-label="Lumo 功能菜单">
    {wide && currentProject ? (
      <div className="lumo-project-switcher" ref={projectSwitcherRef}>
        <button
          type="button"
          ref={projectTriggerRef}
          className="lumo-project-current"
          onClick={() => setProjectMenuOpen(!projectMenuOpen)}
          aria-label={`当前项目：${currentProject.name ?? currentProject.id}`}
          aria-haspopup="menu"
          aria-expanded={projectMenuOpen}
        >
          <span className="lumo-project-initial" aria-hidden="true">{(currentProject.name ?? currentProject.id).slice(0, 1)}</span>
          <div className="lumo-project-info">
            <b>{currentProject.name ?? currentProject.id}</b>
            <small>{projectStatusLabel(currentProject.status)}</small>
          </div>
          {/* 画出来的 V 而不是文字 `⌄`：那个字形的墨迹落在它的 em 框里偏低，网格居中之后
              看过去仍然歪 6–7px，而它偏多少取决于字体回退到了哪一个。图形没有这个自由度。 */}
          <i className="lumo-project-caret" aria-hidden="true">
            <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M2.75 4.5 6 7.75l3.25-3.25" /></svg>
          </i>
        </button>
        {projectMenuOpen ? (
          <div className="lumo-project-menu" role="menu" aria-label="切换项目" ref={projectMenuRef}>
            {/* 活跃与已归档分组。原先是一张平表，靠每行那个小字去分——而小字正是人扫读时
                最先跳过的东西，于是「已归档」和「活跃」在列表里长得一模一样。 */}
            {([['活跃', projects.filter(project => project.status !== 'archived')],
              ['已归档', projects.filter(project => project.status === 'archived')]] as const)
              .map(([label, list]) => list.length === 0 ? null : <div className={label === '已归档' ? 'lumo-project-group archived' : 'lumo-project-group'} key={label}>
                <span className="lumo-project-group-label">{label}</span>
                {list.map(project => (
                  <button
                    key={project.id}
                    type="button"
                    role="menuitem"
                    aria-current={project.id === currentProjectId}
                    className={project.id === currentProjectId ? 'selected' : ''}
                    onClick={() => selectProject(project.id)}
                  >
                    <span className="lumo-project-initial" aria-hidden="true">{(project.name ?? project.id).slice(0, 1)}</span>
                    <span>
                      <b>{project.name ?? project.id}</b>
                      <small>{projectStatusLabel(project.status)}</small>
                    </span>
                    {project.id === currentProjectId ? <i aria-hidden="true">✓</i> : null}
                  </button>
                ))}
              </div>)}
          </div>
        ) : null}
      </div>
    ) : null}
    {wide && ready && !localMode ? <DailyBrief request={api} open={()=>openOperationsTarget({kind:'area',area:'progress'})}/> : null}
    {wide && <WorkbenchGuide local={localMode} bridge={bridge} />}
    {visibleSurfaces.map(surface => <button type="button" key={surface} className={active === surface ? 'active' : ''} aria-current={active === surface ? 'page' : undefined} title={surfaceMeta[surface].label} aria-label={surfaceMeta[surface].label} onClick={() => openSurface(surface)}><Glyph surface={surface} />{wide ? <span>{surfaceMeta[surface].label}</span> : null}</button>)}
  </nav>
}

