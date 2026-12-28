import type { NodeState, DeploymentState, Overview } from './surface-types.ts'
import { ApiError, api } from './api.ts'
import { Glyph, BusyButton } from './surface-shell.tsx'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { employeeFlowEdges, layoutCollaboration, NODE_LIFT_Y, type AgentInput, type EmployeeInput, type EmployeeState, type FlowTaskInput } from './collaboration-layout.ts'
import { layoutTaskBoard, type BoardTaskInput, type BoardTaskState, type TeamProgressInput } from './collaboration-board.ts'
import { ThreadBoardPanel } from './cluster-panels.tsx'
import { WorkforceProgressPanel } from './workforce-progress-panel.tsx'
import { TeamLauncher, type TeamCapabilities } from './team-launcher.tsx'
import { openOperationsTarget } from './operations-navigation.ts'
import type { ThreadFacts } from './thread-board.ts'
import type { NativeConversationBridge } from './conversation-bridge.ts'
import { MachineHandoffLauncher } from './machine-handoff-launcher.tsx'
import { prepareTaskConversation } from './skill-conversation.ts'
import { localizedTaskState } from './task-labels.ts'

// 协作空间：**节点是注册节点的员工，边是员工之间的上下游，智能体挂在它服务的员工下面。**
//
// 拼接全在 `collaboration-layout.ts` 的纯函数里（有单测）；这里只负责取四个面、渲染，
// 以及把「未绑定」如实画出来。
//
// 四个面各司其职，**谁也不替谁说话**：
//   `/lumo/api/users`                 → 员工是谁
//   `/lumo/api/desktop-nodes`         → 每个员工名下有哪些注册节点、在不在线
//   `/lumo/api/delegations`           → 任务在谁手里；上下游由父子任务的承担者折出来
//   `/lumo/api/collaboration/teams`   → dsh 的团队名册；成员靠 `ownerUserId` 挂到员工下
//
// 四个读面**各自降级**：任何一个拿不到，只在图上少一块并说明原因，不让整张图变空——
// 空图读起来是「组织里没有任何协作」，那是一个结论，而事实只是某个面没读到。
const employeeStateLabels: Record<EmployeeState, string> = {
  'awaiting-review': '等待审核',
  offline: '节点离线',
  blocked: '下游阻塞',
  executing: '执行中',
  delivered: '已交付',
  queued: '排队中',
  unknown: '无任务',
}

const boardTaskStateLabels: Record<BoardTaskState, string> = {
  // 「可认领」与「阻塞」都来自 `teamProgress()` 的派生集合，不是从状态字面量推的——
  // pending 的任务里，这两者的差别正是整张任务板唯一值得区分的一件事。
  ready: '可认领',
  blocked: '阻塞',
  executing: '执行中',
  delivered: '已完成',
  failed: '失败',
  queued: '排队中',
  unknown: '状态未知',
}

interface CollabUser { id: string; display_name?: string; status?: string }
interface CollabNode { id: string; owner_user_id?: string; status?: string }
interface CollabTeamMember { name: string; role?: string; model?: string; status?: string; ownerUserId?: string }
interface CollabTeam {
  id: string
  name: string
  topology?: string
  settled?: boolean
  members?: CollabTeamMember[]
  // 宿主路由把 `team.tasks` 与 `progress` 一起带出来了（见 lumo-ui/src/index.ts 的
  // collaboration/teams 分支）。任务板视图直接用它们，**不在客户端重算 ready/blocked**
  // ——那套判据是 agentTeams 自己的定义，重算就会有两份会分叉的规则。
  tasks?: BoardTaskInput[]
  progress?: TeamProgressInput
}

/**
 * `/lumo/api/delegations` 的行：协作图与线程看板读的是**同一批行**，只是两份切片。
 *
 * 分开声明而不是各拿一个宽类型：图要的是承担者与父子关系，看板要的是时间戳与节点
 * （静默时长、等待上限都落在 `updated_at` 上）。合成一个类型之后，两边会开始互相以为
 * 对方已经读过自己要的字段——而「看板把没有时间戳的行当成刚有动静」这类错不会报错。
 */
type DelegationRow = FlowTaskInput & ThreadFacts
interface ThreadFleet {
  threads: ThreadFacts[]
  capabilities: { threadRegistry: boolean; controlState: boolean }
  errors: string[]
  pagination?: { nextTaskCursor: string; nextThreadCursor: string; taskCount: number }
}

/**
 * 渲染坐标系：`renderY(y) = -y`。
 *
 * 布局函数给的 y 是 `-depth * NODE_LIFT_Y`（越深越靠上），取反之后**上游落在上面、
 * 下游往下流**——这是读图的人默认的方向，也是「谁在等谁」这句话的读法。
 *
 * 取反只发生在渲染这一层，`collaboration-layout.ts` 一个字不动：位置的确定性来自
 * 那个纯函数（同深度按 id 排序、同一批数据换个顺序请求位置不变），这里只决定哪一头朝上。
 */
function nodeTransform(x: number, y: number): CSSProperties {
  // 用 translate(-50%,-50%) 让节点以自己的中心落在给定坐标上，不再靠
  // `margin: -48px 0 0 -88px` 这种把节点尺寸写死一半的写法——卡片高度随内容变，
  // 那个 48 从来只是近似，改一次字号就会歪。
  return { transform: `translate(calc(${x}px - 50%), calc(${-y}px - 50%))` }
}

/** 层带：一层一条横线加一个层号，给「同一层」一条横向基准。 */
function layerTransform(level: number): CSSProperties {
  return { transform: `translate(0, ${level * NODE_LIFT_Y}px)` }
}

/**
 * 一条光轨的几何：**从 from 摆到 to**。
 *
 * 元素锚在 from（`left:50%/top:50%` 让世界原点落在画布中心），`transform-origin: 0 50%`
 * 让旋转绕它的左端发生，长度取两点距离——于是它恰好覆盖 from→to 这一段。
 *
 * 旧写法把元素锚在**中点**却仍按全长延伸，画出来的是 mid → (3·to − from)/2：
 * 前半段没画，末端还多出一截越过目标、指向空气的线。这张图「谁给谁供活」全靠这几条线，
 * 所以那不是一个视觉小瑕疵——它是在陈述一个不成立的关系。
 */
function railGeometry(from: { x: number; y: number }, to: { x: number; y: number }): CSSProperties {
  const dx = to.x - from.x
  const dy = from.y - to.y
  return {
    width: `${Math.hypot(dx, dy).toFixed(1)}px`,
    transform: `translate(${from.x}px, ${-from.y}px) rotate(${((Math.atan2(dy, dx) * 180) / Math.PI).toFixed(2)}deg)`,
  }
}

/**
 * 世界层的变换：缩放 + 把整张图垂直居中。
 *
 * 平移量要**乘 zoom**：transform 从右往左生效，`translateY(…) scale(…)` 是先缩放再平移，
 * 平移落在父坐标系里。少了这个乘法，图会随着缩放一路滑出画布。
 */
function worldTransform(levels: number, zoom: number): CSSProperties {
  const centre = ((Math.max(levels, 1) - 1) / 2) * NODE_LIFT_Y
  return { transform: `translateY(${(-centre * zoom).toFixed(1)}px) scale(${zoom})` }
}

/** 图例的一行：颜色条 + 状态名 + 在当前这张图上出现的次数。 */
function CollaborationLegend({ entries }: { entries: Array<{ state: string; label: string; count: number }> }): ReactNode {
  return <div className="lumo-collaboration-legend">
    {entries.map(entry => <div key={entry.state} className={entry.state}>
      <i aria-hidden="true" />
      <span>{entry.label}</span>
      <em>{entry.count}</em>
    </div>)}
  </div>
}

function collaborationReadError(reason: unknown): string {
  if (reason instanceof ApiError) {
    const detail = typeof reason.body === 'object' && reason.body !== null
      ? (reason.body as { detail?: unknown }).detail : undefined
    return `${reason.status} · ${typeof detail === 'string' && detail !== '' ? detail : reason.message}`
  }
  return reason instanceof Error ? reason.message : String(reason)
}

export function CollaborationSurface({ onClose, bridge, handOffDelegationGoal }: { onClose(): void; bridge: NativeConversationBridge | null; handOffDelegationGoal(goal: string, surface: 'operations'): void }) {
  const [teamCapabilities, setTeamCapabilities] = useState<TeamCapabilities | null>(null)
  const [users, setUsers] = useState<CollabUser[] | null>(null)
  const [nodes, setNodes] = useState<CollabNode[] | null>(null)
  const [delegations, setDelegations] = useState<DelegationRow[] | null>(null)
  const [threadFleet, setThreadFleet] = useState<ThreadFleet | null>(null)
  const [teams, setTeams] = useState<CollabTeam[] | null>(null)
  const [runtimeNodes, setRuntimeNodes] = useState<NodeState[] | null>(null)
  const [deploymentMode, setDeploymentMode] = useState<DeploymentState['mode'] | null>(null)
  const [absent, setAbsent] = useState<string[]>([])
  const [errorDetails, setErrorDetails] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  // 任务板上选中的是**任务**，不是人。两张图各选各的：右栏该说谁的事，取决于你点的是
  // 哪张图上的东西。共用一个 selected 的后果是任务板上点一个任务、右栏开始讲某位员工的
  // 注册节点——答非所问比不答更费人的时间。
  const [selectedTask, setSelectedTask] = useState<string | null>(null)
  const [zoom, setZoom] = useState(0.8)
  // 三个视图共用同一批读面，切换时同一件事不会跳到别处：
  //   'people' 答「谁在等谁」，'board' 答「哪一条卡住了」，
  //   'threads' 答「现在该我做什么」——而且是分格回答：要进入心流的审，与只要一次点击的答。
  const [view, setView] = useState<'people' | 'board' | 'threads' | 'progress'>('people')
  const [teamId, setTeamId] = useState<string | null>(null)
  const [goal, setGoal] = useState('')
  const [fleetPages, setFleetPages] = useState([{ task: '', thread: '' }])
  const fleetPagesRef = useRef(fleetPages)
  const loadGeneration = useRef(0)
  const fleetPage = fleetPages[fleetPages.length - 1]!

  const load = useCallback(async (requestedPages?: { task: string; thread: string }[]) => {
    const generation = ++loadGeneration.current
    const targetPages = requestedPages ?? fleetPagesRef.current
    const targetPage = targetPages[targetPages.length - 1]!
    setLoading(true)
    // 先读部署形态。Standalone/Local 的三个治理面有明确的 Cluster 门禁；
    // 在那两种形态里请求它们只会得到永久的 403，不能当成暂时故障提示重试。
    const [overviewFace, teamFace] = await Promise.allSettled([
      api<Overview>('/lumo/api/overview'),
      api<{ teams?: CollabTeam[]; capabilities?: TeamCapabilities | null }>('/lumo/api/collaboration/teams'),
    ])
    if (generation !== loadGeneration.current) return
    const missing: string[] = []
    const details: Record<string, string> = {}
    const failed = (label: string, reason: unknown): null => {
      missing.push(label)
      details[label] = collaborationReadError(reason)
      return null
    }
    const mode = overviewFace.status === 'fulfilled' ? overviewFace.value.deployment.mode : null
    const clusterOnly = mode === 'local' || mode === 'standalone'
    setDeploymentMode(mode)
    setTeamCapabilities(teamFace.status === 'fulfilled' ? teamFace.value.capabilities ?? null : null)
    setTeams(teamFace.status === 'fulfilled' ? teamFace.value?.teams ?? [] : failed('智能体名册', teamFace.reason))
    // Scheduler 的 `/v1/nodes` 在 Standalone / Cluster 形态背后读 Nacos Naming。
    setRuntimeNodes(overviewFace.status === 'fulfilled' ? overviewFace.value.cluster.nodes ?? [] : failed('Nacos 节点目录', overviewFace.reason))
    if (clusterOnly) {
      setUsers(null)
      setNodes(null)
      setDelegations(null)
      setThreadFleet(null)
      setSelected(null)
      setView('board')
    } else {
      // Cluster 三个治理面各自降级；overview 失败时也尝试读取，避免丢掉可用数据。
      const [userFace, nodeFace, delegationFace, threadFace] = await Promise.allSettled([
        api<{ users?: CollabUser[] }>('/lumo/api/users'),
        api<{ nodes?: CollabNode[] }>('/lumo/api/desktop-nodes'),
        api<DelegationRow[] | { tasks: DelegationRow[] }>('/lumo/api/delegations'),
        api<ThreadFleet>(`/lumo/api/collaboration/threads?${new URLSearchParams({ task_cursor: targetPage.task, thread_after: targetPage.thread })}`),
      ])
      if (generation !== loadGeneration.current) return
      setUsers(userFace.status === 'fulfilled' ? userFace.value?.users ?? [] : failed('员工目录', userFace.reason))
      setNodes(nodeFace.status === 'fulfilled' ? nodeFace.value?.nodes ?? [] : failed('注册节点', nodeFace.reason))
      const taskRows = delegationFace.status === 'fulfilled'
        ? Array.isArray(delegationFace.value) ? delegationFace.value : delegationFace.value?.tasks : undefined
      setDelegations(Array.isArray(taskRows) ? taskRows : failed('委派任务', delegationFace.status === 'rejected' ? delegationFace.reason : '响应不是任务列表'))
      if (threadFace.status === 'fulfilled' && Array.isArray(threadFace.value?.threads)
        && typeof threadFace.value?.capabilities?.controlState === 'boolean'
        && typeof threadFace.value?.capabilities?.threadRegistry === 'boolean' && Array.isArray(threadFace.value.errors)
        && (targetPage.thread === '' || threadFace.value.capabilities.threadRegistry)
        && (threadFace.value.pagination === undefined || (
          threadFace.value.pagination !== null && typeof threadFace.value.pagination === 'object'
          && typeof threadFace.value.pagination.nextTaskCursor === 'string'
          && typeof threadFace.value.pagination.nextThreadCursor === 'string'
          && Number.isInteger(threadFace.value.pagination.taskCount)
          && threadFace.value.pagination.taskCount >= 0 && threadFace.value.pagination.taskCount <= 200))) {
        setThreadFleet(threadFace.value)
        fleetPagesRef.current = targetPages
        setFleetPages(targetPages)
        if (threadFace.value.errors.length > 0) failed('线程聚合', threadFace.value.errors.join('；'))
      } else {
        // Keep the last successful page and its cursor together. A failed page
        // read must never relabel the default delegation list as the next page.
        if (threadFace.status === 'rejected' && threadFace.reason instanceof ApiError
          && (threadFace.reason.status === 401 || threadFace.reason.status === 403)) {
          setThreadFleet(null)
          setDelegations(null)
          fleetPagesRef.current = [{ task: '', thread: '' }]
          setFleetPages(fleetPagesRef.current)
          failed('线程聚合', threadFace.reason)
        } else failed('线程聚合', `读取失败，仍显示上次成功读取的页面；${collaborationReadError(threadFace.status === 'rejected' ? threadFace.reason : '响应不是可读的线程页')}`)
      }
      if (userFace.status === 'fulfilled') {
        const first = (userFace.value?.users ?? [])[0]
        if (first !== undefined) setSelected(current => current ?? first.id)
      }
    }
    setAbsent(missing)
    setErrorDetails(details)
    setUpdatedAt(new Date())
    setLoading(false)
  }, [])

  useEffect(() => {
    void load()
    return () => { loadGeneration.current++ }
  }, [load])

  const employees = useMemo<EmployeeInput[]>(() => (users ?? []).map(user => ({
    id: user.id,
    name: user.display_name ?? user.id,
    // 条件展开而不是直接写 `status: node.status`：客户端配置开了
    // exactOptionalPropertyTypes，「有值但可能是 undefined」与「这个键可以没有」
    // 是两回事——把 undefined 显式塞进可选属性在这里是类型错误，而在别处只是不严谨。
    nodes: (nodes ?? []).filter(node => node.owner_user_id === user.id)
      .map(node => ({ id: node.id, ...node.status === undefined ? {} : { status: node.status } })),
  })), [users, nodes])

  const agents = useMemo<AgentInput[]>(() => (teams ?? []).flatMap(team =>
    (team.members ?? []).map(member => ({
      name: member.name,
      ...member.role === undefined ? {} : { role: member.role },
      ...member.model === undefined ? {} : { model: member.model },
      ...member.status === undefined ? {} : { status: member.status },
      // **原样透传**：缺省就是缺省。这里若补一个空串，客户端就再也分不出
      // 「没绑定」与「绑定到了一个空 id」，而图上看起来都只是「没挂上」。
      ...member.ownerUserId === undefined ? {} : { ownerUserId: member.ownerUserId },
      teamId: team.id,
      teamName: team.name,
    }))), [teams])

  const graph = useMemo(() => {
    const tasks = delegations ?? []
    const edges = employeeFlowEdges(tasks, new Set(employees.map(employee => employee.id)))
    return layoutCollaboration(employees, edges, tasks, agents)
  }, [employees, delegations, agents])

  const positioned = useMemo(() => new Map(graph.placed.map(node => [node.id, node])), [graph])
  const selectedEmployee = selected === null ? undefined : positioned.get(selected)

  // 任务板**按团队**：TeamTask 属于某个团队，不跨团队存在。
  const activeTeam = useMemo(() => {
    if (teams === null || teams.length === 0) return null
    return teams.find(team => team.id === teamId) ?? teams[0] ?? null
  }, [teams, teamId])
  const board = useMemo(() => activeTeam === null
    ? null
    : layoutTaskBoard(activeTeam.tasks ?? [], activeTeam.progress ?? null), [activeTeam])
  const boardPlaced = useMemo(() => new Map((board?.placed ?? []).map(node => [node.id, node])), [board])
  const selectedTaskNode = selectedTask === null ? undefined : boardPlaced.get(selectedTask)
  const selectedTaskFlow = useMemo(() => {
    if (selectedTask === null || board === null) return { upstream: [] as string[], downstream: [] as string[] }
    const label = (id: string): string => boardPlaced.get(id)?.subject ?? id
    return {
      upstream: board.edges.filter(edge => edge.to === selectedTask).map(edge => label(edge.from)),
      downstream: board.edges.filter(edge => edge.from === selectedTask).map(edge => label(edge.to)),
    }
  }, [board, boardPlaced, selectedTask])
  // 图例只列**当前这张图上真出现过的**状态。写死一张全量表迟早会说出一个图上没有的状态，
  // 而图例的全部用处就是替读的人解释他正看着的这一张图。顺序取状态表本身的顺序
  // （即 employeeState 的优先级），所以「最该被看到的」排在最前。
  const employeeLegend = useMemo(() => (Object.keys(employeeStateLabels) as EmployeeState[])
    .map(state => ({ state, label: employeeStateLabels[state], count: graph.placed.filter(node => node.state === state).length }))
    .filter(entry => entry.count > 0), [graph])

  const totalDesktopNodes = employees.reduce((sum, employee) => sum + (employee.nodes?.length ?? 0), 0)
  const onlineDesktopNodes = employees.reduce((sum, employee) => sum + (employee.nodes?.filter(node => node.status?.trim().toUpperCase() === 'ONLINE').length ?? 0), 0)
  const attentionCount = graph.placed.filter(node => ['awaiting-review', 'blocked', 'offline'].includes(node.state)).length
  const executingCount = graph.placed.filter(node => node.state === 'executing').length
  const clusterOnly = deploymentMode === 'local' || deploymentMode === 'standalone'
  const readableFaces = clusterOnly ? 2 : 5
  const teamTasks = (teams ?? []).flatMap(team => team.tasks ?? [])
  const viewMeta = view === 'people'
    ? { eyebrow: '组织脉络', title: '协作关系图', description: '从上游到下游，查看每个人正在推进什么，以及谁在等待谁。' }
    : view === 'board'
      ? { eyebrow: '任务依赖', title: '任务流向图', description: '沿着依赖关系定位阻塞点，快速找到可以立即认领的下一步。' }
      : { eyebrow: '注意力路由', title: '线程看板', description: '把需要深度审阅、轻量回应和持续观察的线程分开处理。' }
  const statusLabel = loading ? '正在同步' : absent.length > 0 ? '部分数据不可用' : clusterOnly ? '单例数据已同步' : '数据已同步'

  return <section className={`lumo-collaboration ${view === 'threads' || view === 'progress' ? 'solo' : ''}`}>
    <header className="lumo-collaboration-hero">
      <button type="button" className="lumo-collaboration-back" onClick={onClose} aria-label="返回对话">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m12.5 4.5-5.5 5.5 5.5 5.5" /><path d="M7.5 10H17" /></svg>
        返回对话
      </button>
      <div className="lumo-collaboration-hero-copy">
        <span className="lumo-collaboration-kicker"><i aria-hidden="true" /> 团队与任务</span>
        <h1>团队协作</h1>
        <p>把团队、任务和需要你做的决定放在同一张图里。先看阻塞，再推进下一步。</p>
      </div>
      <div className={`lumo-collaboration-sync ${absent.length > 0 ? 'degraded' : ''}`}>
        <div className="lumo-collaboration-sync-head"><span>数据链路</span><b><i aria-hidden="true" />{statusLabel}</b></div>

        <div className="lumo-collaboration-sync-foot"><span>{absent.length > 0 ? `缺少 ${absent.length} 个读面` : `${readableFaces} 个适用读面连接正常`}</span><time>{updatedAt === null ? '等待首次同步' : `更新于 ${updatedAt.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`}</time></div>
        <button type="button" className="lumo-collaboration-refresh" onClick={() => void load()} disabled={loading}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M16 7a6.5 6.5 0 1 0 .2 5.4" /><path d="M16 3v4h-4" /></svg>
          {loading ? '同步中' : '重新读取'}
        </button>
      </div>
    </header>

    {clusterOnly ? <div className="lumo-collaboration-metrics" aria-label="协作概览">
      <div><span>智能体团队</span><b>{teams === null ? '—' : teams.length}</b><small>{teams === null ? '名册未读到' : '本节点的团队'}</small></div>
      <div><span>团队成员</span><b>{teams === null ? '—' : agents.length}</b><small>由智能体名册提供</small></div>
      <div><span>团队任务</span><b>{teams === null ? '—' : teamTasks.length}</b><small>按团队展示依赖</small></div>
      <div><span>执行节点</span><b>{runtimeNodes === null ? '—' : runtimeNodes.length}</b><small>Nacos 健康实例</small></div>
    </div> : <div className="lumo-collaboration-metrics" aria-label="协作概览">
      <div><span>团队成员</span><b>{graph.placed.length}</b><small>{graph.unbound.length > 0 ? `${graph.unbound.length} 个智能体待绑定` : '绑定关系正常'}</small></div>
      <div><span>正在推进</span><b>{executingCount}</b><small>{delegations?.length ?? 0} 条任务线程</small></div>
      <div className={attentionCount > 0 ? 'attention' : ''}><span>需要关注</span><b>{attentionCount}</b><small>{attentionCount > 0 ? '审核、阻塞或离线' : '当前没有阻塞'}</small></div>
      <div><span>员工节点在线</span><b>{onlineDesktopNodes}<i>/{totalDesktopNodes}</i></b><small>{totalDesktopNodes === 0 ? '尚未注册节点' : `${Math.round((onlineDesktopNodes / totalDesktopNodes) * 100)}% 可用`}</small></div>
    </div>}

    <section className="lumo-collaboration-fleet" aria-label="Nacos 执行节点">
      <header><div><span>execution layer</span><b>Nacos 执行节点</b></div><em>{runtimeNodes === null ? '读取失败' : `${runtimeNodes.length} 个健康实例`}</em></header>
      {runtimeNodes === null
        ? <p>节点目录这次没有返回；协作图仍保留其他读面的真实结果。</p>
        : runtimeNodes.length === 0
          ? <p>当前 realm 的 Nacos 目录里没有健康、已启用的执行节点。</p>
          : <div className="lumo-collaboration-fleet-list">{runtimeNodes.map((node, index) => <article key={node.node_id ?? `${node.cluster_id ?? 'node'}-${index}`}>
            <i aria-hidden="true" /><div><b>{node.node_id ?? '未命名节点'}</b><span>{node.cluster_id ?? 'default'} · 容量 {node.capacity ?? 1}</span></div>
            <small>{node.residency || '未声明驻留域'}</small>
            <em>{(node.capabilities ?? []).length > 0 ? (node.capabilities ?? []).join(' · ') : '通用执行'}</em>
          </article>)}</div>}
    </section>

    <div className="lumo-collaboration-commandbar">
      <div className="lumo-collaboration-views" role="tablist" aria-label="协作视图">
        <button type="button" role="tab" aria-label="协作空间" aria-selected={view === 'people'} className={view === 'people' ? 'active' : ''} disabled={clusterOnly} onClick={() => setView('people')}><span>协作空间</span><small>{clusterOnly ? '需就绪的集群' : '谁在等待谁'}</small></button>
        <button type="button" role="tab" aria-label="任务流向" aria-selected={view === 'board'} className={view === 'board' ? 'active' : ''} onClick={() => setView('board')}><span>任务流向</span><small>哪里被卡住</small></button>
        <button type="button" role="tab" aria-label="团队进度" aria-selected={view === 'progress'} className={view === 'progress' ? 'active' : ''} disabled={clusterOnly} onClick={() => setView('progress')}><span>团队进度</span><small>进展、阻塞与交接</small></button>
        <button type="button" role="tab" aria-label="线程看板" aria-selected={view === 'threads'} className={view === 'threads' ? 'active' : ''} disabled={clusterOnly} onClick={() => setView('threads')}><span>线程看板</span><small>{clusterOnly ? '需就绪的集群' : '现在处理什么'}</small></button>
      </div>
      <div className="lumo-collaboration-controls">
        {view === 'board' && teams !== null && teams.length > 0
          ? <label className="lumo-collaboration-team-filter"><span>团队</span><select aria-label="选择团队" value={activeTeam?.id ?? ''} onChange={event => setTeamId(event.target.value)}>{teams.map(team => <option key={team.id} value={team.id}>{team.name}</option>)}</select></label>
          : null}
        {view === 'threads' || view === 'progress' ? null : <span className="lumo-collaboration-zoom" aria-label="画布缩放">
          <button type="button" aria-label="缩小空间" onClick={() => setZoom(value => Math.max(0.4, Number((value - 0.1).toFixed(2))))}>−</button>
          <span>{Math.round(zoom * 100)}%</span>
          <button type="button" aria-label="放大空间" onClick={() => setZoom(value => Math.min(1.6, Number((value + 0.1).toFixed(2))))}>＋</button>
        </span>}
      </div>
    </div>

    {view === 'progress' ? <WorkforceProgressPanel request={api} onOpen={id => openOperationsTarget({ kind: 'task', id })} /> : <div className={`lumo-collaboration-layout ${view === 'threads' ? 'solo' : ''}`}>
    <main className="lumo-collaboration-stage">
      <header className="lumo-collaboration-panel-head">
        <div><span>{viewMeta.eyebrow}</span><h2>{viewMeta.title}</h2><p>{viewMeta.description}</p></div>
        <p className="lumo-collaboration-caption">{view === 'people'
          ? `${graph.placed.length} 名员工 · ${graph.edges.length} 条上下游 · ${graph.unbound.length} 个未绑定智能体`
          : view === 'threads'
            ? `${threadFleet?.threads.length ?? delegations?.length ?? 0} 条线程与任务（当前页） · 按注意力分五格`
            : board === null
              ? '还没有可显示的团队'
              : `${board.placed.length} 条任务 · ${board.edges.length} 条依赖 · 阻塞 ${board.placed.filter(node => node.state === 'blocked').length} · 可认领 ${board.placed.filter(node => node.state === 'ready').length}`}</p>
      </header>
      {(deploymentMode === 'cluster' || deploymentMode === 'local') && <nav className="lumo-fleet-pages" aria-label="电脑与执行环境">
        <MachineHandoffLauncher mode={deploymentMode} onContinue={value => {
          if (!prepareTaskConversation(value, bridge)) throw new Error('请先打开一个对话再带入草稿。')
        }} />
        <MachineHandoffLauncher mode={deploymentMode} sandbox />
      </nav>}
      {clusterOnly ? <div className="lumo-collaboration-notice" role="status">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3 18 17H2z" /><path d="M10 7v4M10 14v.1" /></svg>
        <span><b>当前是{deploymentMode === 'local' ? '本地单机' : '服务器单例'}部署</b>员工目录、注册节点和委派任务由就绪的 Cluster 提供。这里展示当前可用的智能体团队与执行节点。</span>
      </div> : null}
      {absent.length > 0 ? <div className="lumo-collaboration-notice" role="status">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3 18 17H2z" /><path d="M10 7v4M10 14v.1" /></svg>
        <span><b>部分信息暂时不可用</b>{absent.map(label => `${label}：${errorDetails[label] ?? '读取失败'}`).join('；')}。画布中的空白不代表没有数据。</span>
      </div> : null}
      {view === 'threads' ? <nav className="lumo-fleet-pages" aria-label="线程与任务分页">
        <span>{loading ? '正在读取 · ' : ''}第 {fleetPages.length} 次读取 · 本页 {threadFleet?.pagination?.taskCount ?? delegations?.length ?? 0} 个任务{threadFleet === null ? '（仅治理任务首批）' : ''}</span>
        <button type="button" disabled={loading || fleetPages.length === 1} onClick={() => void load(fleetPages.slice(0, -1))}>返回上一页</button>
        <button type="button" disabled={loading || fleetPages.length === 1} onClick={() => void load([{ task: '', thread: '' }])}>回到首页</button>
        <button type="button" disabled={loading || !threadFleet?.pagination?.nextThreadCursor} onClick={() => void load([...fleetPages, { task: fleetPage.task, thread: threadFleet!.pagination!.nextThreadCursor }])}>下一批线程</button>
        <button type="button" disabled={loading || !threadFleet?.pagination?.nextTaskCursor} onClick={() => void load([...fleetPages, { task: threadFleet!.pagination!.nextTaskCursor, thread: '' }])}>下一页任务</button>
      </nav> : null}
      {view === 'threads'
        ? <ThreadBoardPanel
          threads={threadFleet?.threads ?? delegations ?? []}
          loading={loading && threadFleet === null && delegations === null}
          error={threadFleet === null && absent.includes('委派任务') ? '线程与任务这次没读到；空白不表示没有线程。' : ''}
          label={localizedTaskState}
          controlState={threadFleet?.capabilities.controlState ?? false}
        />
        : view === 'board'
        ? (board === null || board.placed.length === 0
          ? <div className={`lumo-collaboration-empty ${teams === null ? 'degraded' : ''}`}><span className="lumo-collaboration-empty-mark"><Glyph surface="operations" /></span><div><b>{teams === null ? '暂时无法读取智能体名册' : teams.length === 0 ? '还没有智能体团队' : '这个团队还没有任务'}</b><p>{teams === null ? '请查看上方的具体错误，修复后重新读取。' : teams.length === 0 ? '团队创建后，成员与任务依赖会显示在这里。' : '任务板按团队展示。目标被分发后，任务与依赖关系会出现在这里。'}</p></div></div>
          : <div className="lumo-collaboration-space">
            <div className="lumo-collaboration-world" style={worldTransform(board.depths, zoom)}>
              {Array.from({ length: board.depths }, (_, level) => <div key={level} className="lumo-collaboration-layer" style={layerTransform(level)}>
                <span>第 {level + 1} 层</span>
              </div>)}
              {board.edges.map(edge => {
                const from = boardPlaced.get(edge.from)
                const to = boardPlaced.get(edge.to)
                if (from === undefined || to === undefined) return null
                return <i key={`${edge.from}->${edge.to}`} className={`lumo-collaboration-rail ${to.state}`} style={railGeometry(from, to)} />
              })}
              {board.placed.map(node => <button
                type="button"
                key={node.id}
                className={`lumo-collaboration-node task ${node.state} ${selectedTask === node.id ? 'selected' : ''}`}
                style={nodeTransform(node.x, node.y)}
                onClick={() => setSelectedTask(node.id)}
              >
                <span className="lumo-collaboration-owner">{node.id} · {node.assignee}</span>
                <b>{node.subject}</b>
                <small className="lumo-collaboration-state">{boardTaskStateLabels[node.state]}</small>
              </button>)}
            </div>
          </div>)
        : loading && users === null && nodes === null
        ? <div className="lumo-collaboration-loading" role="status" aria-label="正在读取员工与注册节点"><i /><i /><i /><span>正在建立协作关系图</span></div>
        : users === null && nodes === null
          ? <div className="lumo-collaboration-empty degraded"><span className="lumo-collaboration-empty-mark"><Glyph surface="collaboration" /></span><div><b>暂时无法建立协作关系图</b><p>员工目录和注册节点都没有返回。可以重新读取，或稍后再试。</p></div><button type="button" onClick={() => void load()}>重新读取</button></div>
        : graph.placed.length === 0
          ? <div className="lumo-collaboration-empty"><span className="lumo-collaboration-empty-mark"><Glyph surface="collaboration" /></span><div><b>等待第一位协作者加入</b><p>当前 realm 还没有员工记录。添加成员和注册节点后，这里会自动形成协作图。</p></div></div>
          : <div className="lumo-collaboration-space">
            <div className="lumo-collaboration-world" style={worldTransform(graph.depths, zoom)}>
              {/* 层带先画，所以它在线与节点之下。层号把「谁在上游」直接写出来，
                  不再让读的人从纵坐标反推——而这张图的全部内容就是这件事。 */}
              {Array.from({ length: graph.depths }, (_, level) => <div key={level} className="lumo-collaboration-layer" style={layerTransform(level)}>
                <span>第 {level + 1} 层</span>
              </div>)}
              {graph.edges.map(edge => {
                const from = positioned.get(edge.from)
                const to = positioned.get(edge.to)
                if (from === undefined || to === undefined) return null
                return <i key={`${edge.from}->${edge.to}`} className="lumo-collaboration-rail" style={railGeometry(from, to)} />
              })}
              {graph.placed.map(node => <button
                type="button"
                key={node.id}
                className={`lumo-collaboration-node ${node.state} ${selected === node.id ? 'selected' : ''}`}
                style={nodeTransform(node.x, node.y)}
                onClick={() => setSelected(node.id)}
              >
                <span className="lumo-collaboration-owner">{node.name}</span>
                {/* 状态与节点数分两行。挤成一行时，196px 的卡片放不下
                    「等待审核 · 注册节点 1/1 在线」，于是它从「在线」中间断开——
                    而中文里断在词中间比换行本身难读得多。 */}
                <small className="lumo-collaboration-state">{employeeStateLabels[node.state]}</small>
                <small className="lumo-collaboration-nodes">注册节点 {node.onlineNodes}/{node.nodeCount} 在线</small>
                {node.agents.length > 0
                  ? <span className="lumo-collaboration-agents">{node.agents.map(item => <i key={item.name} title={item.role ?? ''}>{item.name}{item.status === 'working' ? ' · 工作中' : ''}</i>)}</span>
                  : <small className="lumo-collaboration-nobody">名下没有智能体</small>}
              </button>)}
            </div>
          </div>}
      {clusterOnly && agents.length > 0 ? <div className="lumo-collaboration-unbound">
        <b>智能体成员 {agents.length}</b><span>{agents.map(item => `${item.name} · ${item.teamName}`).join('、')}</span>
      </div> : !clusterOnly && graph.unbound.length > 0 ? <div className="lumo-collaboration-unbound">
        <b>未绑定智能体 {graph.unbound.length}</b>
        {/* 单独成区而不是随便挂一个人：挂错人的智能体看起来是正常的，比空着难发现得多。 */}
        <span>这些成员没有 `ownerUserId`，因此不知道它们为谁工作。{graph.unbound.map(item => item.name).join('、')}</span>
      </div> : null}
    </main>
    {/* 线程看板**没有右栏**：它吃的是同一个委派读面、五格自带全部信息，而预留着的
        320–380px 会把五格各挤到九十来像素宽——「陈亦然 · 12 分 钟前」那种拦腰断词
        就是这么挤出来的。看板要的是宽度，不是面板。 */}
    {view === 'threads' ? null : <aside className="lumo-collaboration-detail">
      <header><span>context</span><b>{view === 'board' ? '任务详情' : '协作者详情'}</b></header>
      {view === 'board'
        ? (selectedTaskNode === undefined
          ? <>
            <div className="lumo-collaboration-detail-card intro"><span className="lumo-collaboration-detail-icon"><Glyph surface="operations" /></span><b>点一个任务查看依赖</b><p>光轨从上游指向下游。阻塞的路径会变成琥珀色，方便快速定位等待点。</p></div>
            {board !== null ? <div className="lumo-collaboration-detail-card"><div className="lumo-collaboration-detail-title"><b>当前团队</b><span>{activeTeam?.name ?? '未选择团队'}</span></div>
              <div className="lumo-compact-list">
                <div><span><b>任务</b><small>{board.placed.length} 条</small></span></div>
                <div><span><b>依赖</b><small>{board.edges.length} 条</small></span></div>
                <div><span><b>阻塞</b><small>{board.placed.filter(node => node.state === 'blocked').length} 条 · 下游全在等</small></span></div>
                <div><span><b>可认领</b><small>{board.placed.filter(node => node.state === 'ready').length} 条 · 现在就能动手</small></span></div>
              </div>
            </div> : null}
          </>
          : <div className="lumo-collaboration-detail-card"><div className="lumo-collaboration-detail-title"><b>{selectedTaskNode.subject}</b><span>{boardTaskStateLabels[selectedTaskNode.state]}</span></div>
            <div className="lumo-compact-list">
              <div><span><b>任务 ID</b><small>{selectedTaskNode.id}</small></span></div>
              <div><span><b>承担者</b><small>{selectedTaskNode.assignee}</small></span></div>
              <div><span><b>依赖链深度</b><small>第 {selectedTaskNode.depth + 1} 层</small></span></div>
              <div><span><b>上游</b><small>{selectedTaskFlow.upstream.length === 0 ? '没有上游，它就是这条链的起点' : selectedTaskFlow.upstream.join('、')}</small></span></div>
              <div><span><b>下游</b><small>{selectedTaskFlow.downstream.length === 0 ? '没有下游' : selectedTaskFlow.downstream.join('、')}</small></span></div>
            </div>
          </div>)
        : <>
          {selectedEmployee === undefined
            ? <div className="lumo-collaboration-detail-card intro"><span className="lumo-collaboration-detail-icon"><Glyph surface="collaboration" /></span><b>选中一名协作者</b><p>查看他的注册节点、上下游深度，以及正在为他工作的智能体。</p></div>
            : <div className="lumo-collaboration-detail-card"><div className="lumo-collaboration-detail-title"><b>{selectedEmployee.name}</b><span>{employeeStateLabels[selectedEmployee.state]}</span></div>
              <div className="lumo-compact-list">
                <div><span><b>注册节点</b><small>{selectedEmployee.nodeCount === 0 ? '该员工还没有注册节点' : `${selectedEmployee.onlineNodes}/${selectedEmployee.nodeCount} 在线`}</small></span></div>
                <div><span><b>名下智能体</b><small>{selectedEmployee.agents.length === 0 ? '没有智能体为他工作' : selectedEmployee.agents.map(item => item.name).join('、')}</small></span></div>
                <div><span><b>上下游深度</b><small>第 {selectedEmployee.depth + 1} 层{graph.edges.some(edge => edge.to === selectedEmployee.id) ? ' · 有上游在给它供活' : ''}</small></span></div>
              </div>
            </div>}
          <div className="lumo-collaboration-detail-card"><div className="lumo-collaboration-detail-title"><b>状态图例</b><span>本图出现的状态</span></div>
            <CollaborationLegend entries={employeeLegend} />
          </div>
        </>}
    </aside>}
    </div>}

    <TeamLauncher capabilities={teamCapabilities} bridge={bridge} onPrepared={onClose} />

    {/* 目标入口。它只把文字交给「项目」里唯一的委派流程，不在这里复制创建契约。 */}
    <form className="lumo-collaboration-goal" onSubmit={event => {
      event.preventDefault()
      const text = goal.trim()
      if (text === '') return
      handOffDelegationGoal(text, 'operations')
      setGoal('')
    }}>
      <div className="lumo-collaboration-goal-copy"><span>新目标</span><b>{clusterOnly ? '治理委派需要就绪的集群' : '把下一件事交给团队'}</b></div>
      <label><Glyph surface="collaboration" /><input value={goal} onChange={event => setGoal(event.target.value)} disabled={clusterOnly} placeholder={clusterOnly ? '当前部署无法使用治理委派' : '描述目标、期望结果和时间要求…'} aria-label="描述目标" /></label>
      <BusyButton type="submit" className="lumo-primary" disabled={clusterOnly || goal.trim() === ''}>下达目标 <span aria-hidden="true">↗</span></BusyButton>
    </form>
  </section>
}
