import { useEffect, useRef, useState } from 'react'
import { api, ApiError } from './api.ts'
import type { HandoffItem } from './machine-handoff-api.ts'
import { BrowserReview, BrowserWorkspace, type BrowserEvent, type BrowserFrame } from './cluster-sandbox-browser.tsx'
import { archiveBlob, isSnapshot, projectPath, ProjectTools, readArchive, type ProjectCommand } from './cluster-sandbox-project.tsx'
import { backendName, SandboxRouting, type Recommendation } from './cluster-sandbox-routing.tsx'
import { expiry, ResidentExpiry, sizeLabel, SnapshotBrowser, type Snapshot, type SnapshotList } from './cluster-sandbox-snapshots.tsx'
import './cluster-sandbox.css'

interface Pool { id: string; title: string }
type Capability = keyof typeof capabilities
interface Profile {
  id: string; language: keyof typeof language; cpus: number; memory_mb: number; pids: number; work_mb: number
  isolation?: 'container' | 'gvisor' | 'kata' | 'default'
  workspace?: 'scratch' | 'readonly'; network?: 'none' | 'internal'
  timeout_seconds?: number; output_kb?: number; actions?: Capability[]
  hourly_usd?: number
  gpus?: number; gpu_available?: number; browser_hosts?: string[]; warm_ready?: number
}
interface Resident {
  id: string; profile: string; state: 'ready' | 'running' | 'creating' | 'removing' | 'paused'
  created_at: string; expires_at: string; auto_snapshot?: boolean; occupied_seconds?: number
}
interface Inventory {
  backend?: Recommendation['backend']; available?: number; auto_snapshot_on_idle?: boolean
  profiles: Profile[]; residents: Resident[]; idle_seconds: number; timeout_seconds: number; capacity: number; used: number; ready_warm?: number
}
interface RunResult {
  stdout: string; stderr: string; exit_code: number; truncated: boolean
  startup_ms: number; execution_ms: number; reused: boolean; prewarmed?: boolean
}
type Operation = { profile: Profile } & (
  | { action: 'create' }
  | { action: 'destroy' | 'pause' | 'resume'; resident: Resident }
  | { action: 'run'; resident?: Resident; code: string }
  | { action: 'read_file'; resident: Resident; filename: string }
  | { action: 'write_file'; resident: Resident; filename: string; text: string }
  | { action: 'restore'; snapshot: string; metadata?: Snapshot }
  | { action: 'delete_snapshot'; metadata: Snapshot }
  | { action: 'browser'; resident: Resident; command: BrowserEvent }
  | ({ resident: Resident } & ProjectCommand)
)

type Props = {
  task?: HandoffItem | undefined; onClose(): void
  mode?: 'local' | 'cluster' | undefined; initialTask?: string | undefined
  initialGpu?: GpuRecommendation
}
export type GpuRecommendation = Recommendation & { language: 'gpu'; minGpus: number }
const language = {
  python: ['Python', '运行 Python 脚本，用 print() 输出结果。'],
  node: ['Node.js', '运行 JavaScript 脚本，用 console.log() 输出结果。'],
  shell: ['Shell', '运行 Shell 命令，可用 pwd 查看当前目录。'],
  'python-check': ['Python 语法检查', '只检查 Python 语法，不执行脚本。'],
  'html-check': ['HTML 静态检查', '粘贴 HTML 源码进行静态检查，不运行 JavaScript。'],
  sql: ['SQLite', '在内存数据库中执行 SQL。请在同一次运行中建表、写入和查询。'],
  wat: ['WebAssembly 文本', '输入 WAT 模块，可导出 _start 作为入口。'],
  browser: ['交互式浏览器', '选择常驻沙箱，加载离线 HTML 或访问允许的域名，使用截图定位页面元素。'],
  project: ['开发项目', '在 /work 管理多层目录与文件，可通过 ZIP 或快照迁移项目。'],
  gpu: ['GPU 计算', '运行需要 GPU 的代码。常驻环境支持项目文件、ZIP 和快照，请核对设备数量和权限。'],
} as const
const isolation = { container: '容器隔离', gvisor: 'gVisor', kata: 'Kata', default: '默认隔离' }
const state = { ready: '空闲', running: '执行中', creating: '创建中', removing: '销毁中', paused: '已暂停' }
const capabilities = {
  temporary: '临时运行', create: '创建', run: '常驻运行', pause: '暂停', resume: '恢复',
  destroy: '销毁', read_file: '读取文件', write_file: '写入文件',
  browser: '浏览器交互', tree: '查看文件树', import_zip: '导入 ZIP', export_zip: '导出 ZIP', snapshot: '创建快照', restore: '恢复快照',
  delete_snapshot: '删除快照',
}
const legacyActions: Capability[] = ['temporary', 'create', 'run', 'destroy']
const hasProjectWorkspace = (profile?: Profile) => profile?.language === 'project' || profile?.language === 'gpu'
function allows(profile: Profile, capability: Capability) {
  if (!Object.hasOwn(language, profile.language)) return false
  if (capability === 'browser' && profile.language !== 'browser') return false
  const projectOnly = ['tree', 'import_zip', 'export_zip', 'snapshot', 'restore', 'delete_snapshot'].includes(capability)
  if (projectOnly && !hasProjectWorkspace(profile)) return false
  if (profile.workspace === 'readonly' && (projectOnly || capability === 'read_file' || capability === 'write_file')) return false
  const actions = profile.actions === undefined ? legacyActions : profile.actions
  return Array.isArray(actions) && actions.includes(capability) && (capability !== 'restore' || actions.includes('create')) &&
    (capability !== 'delete_snapshot' || actions.includes('snapshot'))
}
const actionLabel = {
  create: '创建常驻沙箱', destroy: '销毁常驻沙箱', run: '执行代码', pause: '暂停常驻沙箱',
  resume: '恢复常驻沙箱', read_file: '读取文件', write_file: '写入文件',
  browser: '浏览器操作', tree: '查看文件树', import_zip: '导入 ZIP', export_zip: '导出 ZIP', snapshot: '创建快照', restore: '恢复快照',
  delete_snapshot: '删除项目快照',
}
const confirmLabel = {
  create: '创建', destroy: '销毁', run: '执行', pause: '暂停', resume: '恢复', read_file: '读取', write_file: '写入',
  browser: '操作', tree: '查看', import_zip: '导入', export_zip: '导出', snapshot: '生成快照', restore: '从快照恢复',
  delete_snapshot: '删除快照',
}
const errors: Record<number, string> = {
  400: '请检查代码、运行环境和目标沙箱。', 401: '请重新登录集群。', 403: '没有权限执行该操作，请检查资源池授权。',
  404: '沙箱、文件或资源池已不可用，请刷新。', 409: '沙箱状态已变化、正在使用或文件已存在，请刷新后核对。',
  413: '代码或文件内容过长，请精简后再试。', 429: '已达到配额或请求频率上限，请稍后再试。',
  503: '沙箱服务暂不可用，请检查资源池。', 504: '执行超时，请先核对沙箱状态。',
}
const errorMessage = (e: unknown) => (e instanceof ApiError && errors[e.status]) || '未能确认操作结果，请先刷新核对状态。'
const profileLabel = (p: Profile) => (language[p.language]?.[0] ?? '未知环境') + ' · ' + p.id
const residentLabel = (r: Resident) => r.id + ' · ' + r.profile + ' · ' + state[r.state]
const validRate = (rate?: number): rate is number => typeof rate === 'number' && Number.isFinite(rate) && rate >= 0
const dollars = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 6 })
const usd = (value: number) => (value > 0 && value < 0.000001 ? '不足 0.000001' : dollars.format(value)) + ' 美元'

function Policy({ profile, timeout }: { profile: Profile; timeout: number }) {
  const actions = (Object.keys(capabilities) as Capability[]).filter(key => allows(profile, key)).map(key => capabilities[key])
  return <aside className="sb-policy" aria-label="环境策略">
    <header>
      <strong>运行环境 · {profileLabel(profile)}</strong>
      <small>{isolation[profile.isolation ?? 'default']} · 工作区{profile.workspace === 'readonly' ? '只读' : '可写'} · {profile.network === 'internal' ? '内部共享网络' : '禁用网络'}</small>
    </header>
    <p>{language[profile.language]?.[1]}</p>
    {profile.network === 'internal' && <p className="sb-danger">该环境使用共享网络，同一网络内的其他沙箱可能相互访问。请勿放入敏感信息。</p>}
    <small>{profile.cpus} CPU{profile.gpus ? ' · ' + profile.gpus + ' GPU' : ''} · 内存 {profile.memory_mb} MB · 工作区 {profile.work_mb} MB · 进程上限 {profile.pids}
      {' · 超时 '}{profile.timeout_seconds ?? timeout} 秒 · 输出 {profile.output_kb === undefined ? '默认上限' : profile.output_kb + ' KiB'}</small>
    {profile.warm_ready !== undefined && <small>该模板预热待用 · {profile.warm_ready}</small>}
    {validRate(profile.hourly_usd) && <small>常驻单价 · {usd(profile.hourly_usd)}/小时</small>}
    {!!profile.gpus && <small>{profile.gpu_available === undefined ? 'GPU 按需调度' : '空闲 GPU · ' + profile.gpu_available}</small>}
    {!!profile.browser_hosts?.length && <small>允许访问 · {profile.browser_hosts.join('、')}</small>}
    <small>允许操作 · {actions.join('、') || '无'}</small>
  </aside>
}

// Use only the gateway's occupancy interval. Creation timestamps can include pool preheating.
function ResidentCosts({ inventory: { profiles, residents } }: { inventory: Inventory }) {
  if (!residents.length || !profiles.some(p => validRate(p.hourly_usd))) return null
  const rows = residents.map(item => {
    const rate = profiles.find(p => p.id === item.profile)?.hourly_usd
    const seconds = item.occupied_seconds
    const amount = validRate(rate) && seconds !== undefined && Number.isSafeInteger(seconds) && seconds >= 0
      ? seconds / 3600 * rate : undefined
    return { item, rate, seconds, amount }
  })
  const priced = rows.flatMap(row => row.amount === undefined ? [] : [row.amount])
  return <details className="sb-costs">
    <summary>我的常驻费用估算 · {priced.length === rows.length ? '合计 ' + usd(priced.reduce((a, b) => a + b, 0))
      : '可估算 ' + priced.length + ' / ' + rows.length + ' 个'}</summary>
    <small>按当前单价和分配至上次刷新的占用时长估算，含暂停时间，不含预热、临时及已回收实例。仅供参考，实际费用以账单为准。</small>
    {rows.map(({ item, rate, seconds, amount }) => <div key={item.id}>
      <code>{item.id}</code> · {item.profile} · {state[item.state]}
      <small>{!validRate(rate) ? '未配置单价' : usd(rate) + '/小时 · ' +
        (amount === undefined ? '缺少有效占用时长' : seconds + ' 秒 · 约 ' + usd(amount))}</small>
    </div>)}
  </details>
}

function Capacity({ inventory }: { inventory: Inventory }) {
  const { profiles, residents, backend, used, capacity, ready_warm, available, timeout_seconds } = inventory
  const assigned = residents.map(item => profiles.find(p => p.id === item.profile))
    .filter((p): p is Profile => !!p && Number.isFinite(p.cpus) && Number.isFinite(p.memory_mb))
  const allocation = assigned.length && assigned.length === residents.length ? assigned.reduce((total, p) => ({
    cpu: total.cpu + p.cpus, memory: total.memory + p.memory_mb, gpu: total.gpu + (p.gpus ?? 0),
  }), { cpu: 0, memory: 0, gpu: 0 }) : undefined
  return <div className="sb-capacity">
    <small>{backend && backendName(backend) + ' · '}已用 {used} / {capacity}
      {ready_warm !== undefined && '（含预热待用 ' + ready_warm + '）'}
      {available !== undefined && ' · 可创建 ' + available} · 默认超时 {timeout_seconds} 秒</small>
    <meter aria-label="资源池已用名额" max={capacity} value={used} />
    {allocation && <small>我的常驻沙箱 {assigned.length} 个 · 模板配额合计 {allocation.cpu} CPU
      {allocation.gpu > 0 && ' · ' + allocation.gpu + ' GPU'} · 内存 {allocation.memory} MB</small>}
    <ResidentCosts inventory={inventory} />
  </div>
}

function sandbox<T>(body: object, signal?: AbortSignal) {
  return api<T>('/lumo/api/sandboxes', {
    method: 'POST', cache: 'no-store', body: JSON.stringify(body), ...(signal && { signal }),
  })
}

const listSnapshots = (pool: string, profile: string, signal: AbortSignal) =>
  sandbox<SnapshotList>({ action: 'list_snapshots', pool, profile }, signal)

export function ClusterSandbox(props: Props) {
  return <SandboxPanel key={JSON.stringify([props.mode, props.task?.id, props.initialGpu])} {...props} />
}

function SandboxPanel({ task, onClose, mode, initialTask, initialGpu }: Props) {
  const title = mode === 'local' ? '本机沙箱' : '集群沙箱'
  const [pools, setPools] = useState<Pool[]>()
  const [selected, setSelected] = useState('')
  const [locked, setLocked] = useState(false)
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [matching, setMatching] = useState(false)
  const [recommended, setRecommended] = useState<Recommendation | GpuRecommendation>()
  const [snapshot, setSnapshot] = useState('')
  const [lastSnapshot, setLastSnapshot] = useState<{ id: string; expiresAt?: string | undefined }>()
  const pool = pools?.find(p => p.id === selected)

  useEffect(() => {
    const controller = new AbortController()
    setError('')
    void sandbox<{ pools?: Pool[] }>({ action: 'pools' }, controller.signal).then(data => {
      if (controller.signal.aborted) return
      const available = data.pools ?? []
      setPools(available)
      if (initialGpu) {
        if (available.some(item => item.id === initialGpu.pool)) {
          setSelected(initialGpu.pool)
          setRecommended(initialGpu)
        } else setError('推荐资源池已不可用，请返回重新匹配或手动选择。')
      } else if (available.length === 1) setSelected(available[0]!.id)
    }).catch(e => { if (!controller.signal.aborted) setError(errorMessage(e)) })
    return () => controller.abort()
  }, [retry])

  return <section className="lumo-sandbox" aria-label={title} aria-busy={locked}>
    <header><strong>{title}</strong>
      <button type="button" disabled={locked} onClick={onClose}>{task ? '返回任务' : initialGpu ? '返回推荐' : '关闭'}</button>
    </header>
    {task && <aside>
      <small>外部任务 · 只读 · {task.source_id} · {task.source_owner}</small>
      <strong>{task.title}</strong>
      <p>{task.text}</p>
      <small>请先核对来源。任务内容不会自动带入代码或执行。</small>
    </aside>}
    {!initialGpu && !!pools?.length && <SandboxRouting pool={selected} task={task} initialTask={initialTask} locked={locked} pending={matching} setPending={setMatching}
      suggest={async (request, signal) => {
        const { recommendation } = await sandbox<{ recommendation: Recommendation | null }>(request, signal)
        return recommendation && pools.some(p => p.id === recommendation.pool) ? recommendation : null
      }}
      select={value => { setSelected(value.pool); setRecommended(value); setError('') }} />}
    {recommended && <small>已匹配 · {recommended.pool} · {backendName(recommended.backend)} · {recommended.profile}，可手动调整。</small>}
    {!!pools?.length && error && <p role="alert">{error}</p>}
    {!pools?.length ? <footer>
      {error ? <p role="alert">{error}</p> : <p role="status">{pools ? mode === 'local' ? '没有可用的本机沙箱，请检查本机沙箱服务及资源池配置。'
        : '没有可用的资源池，请检查集群配置和账号权限。' : '正在查询资源池…'}</p>}
      {(pools || error) && <button type="button" onClick={() => setRetry(n => n + 1)}>重新查询</button>}
    </footer> : <label>资源池
      <select aria-label="资源池" disabled={locked || matching} value={selected} onChange={e => { setSelected(e.target.value); setRecommended(undefined); setError('') }}>
        <option value="" disabled>选择可用的资源池</option>
        {pools.map(p => <option value={p.id} key={p.id}>{p.title} · {p.id}</option>)}
      </select>
    </label>}
    {lastSnapshot && <aside><strong>最近创建的快照{lastSnapshot.expiresAt && ' · 到期时间 ' + expiry(lastSnapshot.expiresAt)}</strong>
      <code>{lastSnapshot.id}</code><small>可切换资源池，选择支持恢复的项目模板，在其他节点新建常驻沙箱。</small>
    </aside>}
    {pool && <fieldset disabled={matching} className="sb-editor">
      <PoolEditor key={pool.id} pool={pool} task={task} setLocked={setLocked} code={code} setCode={setCode}
        recommended={recommended} resetChoice={() => setRecommended(undefined)} snapshot={snapshot} setSnapshot={setSnapshot}
        remember={(id, expiresAt) => { setSnapshot(id); setLastSnapshot({ id, expiresAt }) }}
        forget={id => {
          if (snapshot === id) setSnapshot('')
          if (lastSnapshot?.id === id) setLastSnapshot(undefined)
        }} />
    </fieldset>}
  </section>
}

type EditorProps = Pick<Props, 'task'> & {
  pool: Pool; setLocked(locked: boolean): void; code: string; setCode(code: string): void
  recommended: Recommendation | GpuRecommendation | undefined; resetChoice(): void
  snapshot: string; setSnapshot(value: string): void; remember(value: string, expiresAt?: string): void
  forget(value: string): void
}
function gpuStillAvailable(choice: GpuRecommendation, match: Profile, inventory: Inventory) {
  const canCreate = allows(match, 'create') && allows(match, 'run')
  const canRun = allows(match, 'temporary')
  const gpus = match.gpus ?? 0
  return (inventory.backend ?? 'docker') === choice.backend && Number.isInteger(gpus) &&
    gpus >= choice.minGpus && (match.gpu_available === undefined || match.gpu_available >= gpus) &&
    (inventory.available ?? 1) > 0 && inventory.used < inventory.capacity &&
    (choice.intent === 'temporary' ? canRun : choice.intent === 'create' ? canCreate : canRun || canCreate)
}
function PoolEditor({ pool, task, setLocked, code, setCode, recommended, resetChoice, snapshot, setSnapshot, remember, forget }: EditorProps) {
  const [inventory, setInventory] = useState<Inventory>()
  const [refresh, setRefresh] = useState(0)
  const [readError, setReadError] = useState('')
  const [persistent, setPersistent] = useState(false)
  const [profileId, setProfileId] = useState('')
  const [residentId, setResidentId] = useState('')
  const [review, setReview] = useState<Operation>()
  const [browsing, setBrowsing] = useState('')
  const [autoSnapshot, setAutoSnapshot] = useState(false)
  const reviewPanel = useRef<HTMLElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [output, setOutput] = useState<{ result: RunResult; target: string }>()
  const [filename, setFilename] = useState('')
  const [text, setText] = useState('')
  const [file, setFile] = useState<{ id: string; filename: string; text: string }>()
  const [files, setFiles] = useState<string[]>()
  const [archive, setArchive] = useState<Blob>()
  const [frame, setFrame] = useState<BrowserFrame>()
  const [draft, setDraft] = useState<BrowserEvent>()
  const applied = useRef<Recommendation | undefined>(undefined)
  const pending = useRef(false)
  const alive = useRef(false)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    if (!review) return
    reviewPanel.current?.focus({ preventScroll: true })
    reviewPanel.current?.scrollIntoView?.({ block: 'start' })
  }, [review])
  useEffect(() => {
    const controller = new AbortController()
    setReadError('')
    void sandbox<Inventory>({ action: 'list', pool: pool.id }, controller.signal).then(data => {
      if (controller.signal.aborted) return
      const profiles = data.profiles ?? []
      setInventory({ ...data, profiles, residents: data.residents ?? [] })
      if (profiles.length === 1 && !recommended) {
        const only = profiles[0]!
        setProfileId(only.id)
        if (!allows(only, 'temporary') && allows(only, 'create')) setPersistent(true)
      }
    }).catch(e => { if (!controller.signal.aborted) setReadError(errorMessage(e)) })
    return () => controller.abort()
  }, [pool.id, refresh])

  const reload = () => { setInventory(undefined); setRefresh(n => n + 1) }
  const selectResident = (id: string) => {
    setResidentId(id); setFilename(''); setText(''); setFile(undefined)
    setFiles(undefined); setArchive(undefined); setFrame(undefined); setDraft(undefined)
  }
  useEffect(() => {
    if (!inventory || !recommended || applied.current === recommended) return
    applied.current = recommended
    const match = inventory.profiles.find(p => p.id === recommended.profile && p.language === recommended.language)
    if (!match || (inventory.backend && inventory.backend !== recommended.backend) ||
        ('minGpus' in recommended && !gpuStillAvailable(recommended, match, inventory))) {
      resetChoice(); setProfileId(''); setError('推荐环境已变化，请重新选择。'); return
    }
    selectResident('')
    setError(''); setProfileId(match.id)
    setPersistent(recommended.intent ? recommended.intent === 'create' : 'minGpus' in recommended ? allows(match, 'create') && allows(match, 'run')
      : !allows(match, 'temporary') || (allows(match, 'create') && (hasProjectWorkspace(match) || match.language === 'browser')))
  }, [inventory, recommended])
  const prepare = (op?: Operation) => {
    setNotice(''); setError(''); setAutoSnapshot(false); setLocked(!!op); setReview(op)
  }
  const confirm = async () => {
    if (!review || pending.current) return
    pending.current = true
    setBusy(true)
    const request = { pool: pool.id, confirmed: true, action: review.action }
    try {
      if (review.action === 'create' || review.action === 'restore') {
        const { resident, startup_ms, prewarmed } = await sandbox<{ resident: Resident; startup_ms: number; prewarmed?: boolean }>({
          ...request, profile: review.profile.id, ...(review.action === 'restore' && { snapshot: review.snapshot }),
          ...(autoSnapshot && { auto_snapshot: true }),
        })
        if (!alive.current) return
        selectResident(resident.id)
        setNotice((review.action === 'restore' ? '已从快照恢复 ' : '已创建 ') + resident.id + '，' + (prewarmed ? '预热环境' : '冷启动') + '耗时 ' + startup_ms + ' ms。')
        if (autoSnapshot && !resident.auto_snapshot) setError('网关未确认启用自动快照，请手动保存重要文件。')
      } else if (review.action === 'delete_snapshot') {
        const response = await sandbox<{ removed: boolean }>({
          ...request, profile: review.profile.id, snapshot: review.metadata.snapshot,
        })
        if (response.removed !== true) throw new Error()
        if (!alive.current) return
        forget(review.metadata.snapshot)
        setNotice('已删除快照 ' + review.metadata.snapshot + '。')
      } else if (review.action === 'destroy') {
        const response = await sandbox<{ removed: boolean }>({ ...request, id: review.resident.id })
        if (!response.removed) throw new Error()
        if (!alive.current) return
        selectResident('')
        setNotice('已销毁 ' + review.resident.id + '。')
      } else if (review.action === 'pause' || review.action === 'resume') {
        const { resident } = await sandbox<{ resident: Resident }>({ ...request, id: review.resident.id })
        if (resident.id !== review.resident.id || resident.state !== (review.action === 'pause' ? 'paused' : 'ready')) throw new Error()
        if (!alive.current) return
        setFile(undefined)
        setNotice((review.action === 'pause' ? '已暂停 ' : '已恢复 ') + resident.id + '。')
      } else if (review.action === 'read_file' || review.action === 'write_file') {
        const target = { id: review.resident.id, filename: review.filename }
        setFile(undefined)
        if (review.action === 'write_file') {
          const response = await sandbox<{ written: boolean }>({ ...request, ...target, text: review.text })
          if (response.written !== true) throw new Error()
          if (!alive.current) return
          setText('')
          setFiles(undefined); setArchive(undefined)
          setNotice((hasProjectWorkspace(review.profile) ? '已保存 /work/' : '已新建 /work/') + review.filename + '。')
        } else {
          const response = await sandbox<{ text: string }>({ ...request, ...target })
          if (typeof response.text !== 'string') throw new Error()
          if (alive.current) setFile({ ...target, text: response.text })
        }
      } else if (review.action === 'browser') {
        setFrame(undefined)
        const page = await sandbox<BrowserFrame>({ ...request, id: review.resident.id, ...review.command })
        if (!page.image || typeof page.title !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/u.test(page.image)) throw new Error()
        if (alive.current) { setFrame(page); setDraft(undefined) }
      } else if (review.action === 'tree') {
        const data = await sandbox<{ files: string[] }>({ ...request, id: review.resident.id })
        if (!Array.isArray(data.files) || !data.files.every(f => typeof f === 'string' && projectPath(f))) throw new Error()
        if (alive.current) setFiles(data.files)
      } else if (review.action === 'snapshot') {
        const data = await sandbox<{ snapshot: string; expires_at?: string }>({ ...request, id: review.resident.id })
        if (!isSnapshot(data.snapshot)) throw new Error()
        if (alive.current) remember(data.snapshot, data.expires_at)
      } else if (review.action === 'import_zip') {
        const archive = await readArchive(review.file)
        if (!alive.current) return
        const data = await sandbox<{ imported: boolean }>({ ...request, id: review.resident.id, archive })
        if (!data.imported) throw new Error()
        if (alive.current) { selectResident(review.resident.id); setNotice('已导入项目，可重新查看文件树。') }
      } else if (review.action === 'export_zip') {
        const data = await sandbox<{ archive: string }>({ ...request, id: review.resident.id })
        if (alive.current) setArchive(archiveBlob(data.archive))
      } else if (review.action === 'run') {
        setOutput(undefined)
        if (review.resident) { setArchive(undefined); setFrame(undefined); setFiles(undefined); setFile(undefined) }
        const result = await sandbox<RunResult>({
          ...request, code: review.code, ...(task && { handoff_id: task.id }),
          ...(review.resident ? { id: review.resident.id } : { profile: review.profile.id }),
        })
        if (!alive.current) return
        if (typeof result?.exit_code !== 'number') throw new Error()
        setOutput({ result, target: review.resident?.id ?? '临时沙箱 · ' + profileLabel(review.profile) })
      }
    } catch (e) {
      if (alive.current) setError(errorMessage(e))
    } finally {
      pending.current = false
      if (alive.current) { setBusy(false); setLocked(false); setReview(undefined); reload() }
    }
  }

  const profile = inventory?.profiles.find(p => p.id === profileId)
  const resident = persistent ? inventory?.residents.find(r => r.id === residentId) : undefined
  const runProfile = persistent ? inventory?.profiles.find(p => p.id === resident?.profile) : profile
  const atCapacity = inventory && ((inventory.available ?? 1) <= 0 ||
    inventory.used >= inventory.capacity && !(profile?.warm_ready ?? inventory.ready_warm))
  const noGpu = profile?.gpu_available !== undefined && profile.gpu_available < (profile.gpus ?? 0)
  const bytes = new TextEncoder().encode(code).byteLength
  const ready = resident?.state === 'ready'
  const paused = resident?.state === 'paused'
  const canRun = runProfile && allows(runProfile, persistent ? 'run' : 'temporary')
    && (persistent ? ready : !atCapacity && !noGpu) && code.trim() && bytes <= 32768
  const canRead = runProfile && allows(runProfile, 'read_file')
  const canWrite = runProfile && allows(runProfile, 'write_file')
  const project = hasProjectWorkspace(runProfile)
  const validFile = project ? projectPath(filename) : /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u.test(filename)
  const fileBytes = new TextEncoder().encode(text).byteLength
  const validText = fileBytes <= 32768 && !text.includes('\0')
  if (review && inventory) return <article ref={reviewPanel} tabIndex={-1} aria-label="核对沙箱操作">
    <strong>确认{actionLabel[review.action]}</strong>
    <p>资源池 · {pool.title} · {pool.id}{inventory.backend && ' · ' + backendName(inventory.backend)}</p>
    {'resident' in review && review.resident && <p>常驻沙箱 · {residentLabel(review.resident)}</p>}
    <Policy profile={review.profile} timeout={inventory.timeout_seconds} />
    {review.action === 'run' && <>
      <p>{review.resident ? '执行超时将销毁此常驻沙箱，并清除 /work 中的文件。' : '本次使用临时沙箱，执行后将清理工作目录。'}</p>
      <pre aria-label="待执行代码">{review.code}</pre>
      <p>确认后将按以上内容执行。请核对目标和代码，避免写入密钥或其他敏感信息。</p>
    </>}
    {review.action === 'create' && <p>创建后会占用资源池配额，空闲超时后自动清理。</p>}
    {review.action === 'destroy' && <p>销毁会删除沙箱 /work 中的文件，此操作无法撤销。</p>}
    {review.action === 'pause' && <p>暂停后无法运行代码或操作文件，沙箱仍占用配额。</p>}
    {review.action === 'resume' && <p>恢复后沙箱可继续使用，不会自动执行编辑器中的代码。</p>}
    {review.action === 'restore' && <>
      <p>快照 · {review.snapshot}</p>
      <p>将在此资源池中创建常驻沙箱并恢复项目文件。请核对快照来源和目标环境。</p>
    </>}
    {review.action === 'delete_snapshot' && <>
      <p>快照 · {review.metadata.snapshot}</p>
      <p className="sb-danger">删除后所有共享此快照的节点都无法再从它恢复。此操作无法撤销，已恢复的沙箱不受影响。</p>
    </>}
    {'metadata' in review && review.metadata && <small>{sizeLabel(review.metadata.bytes)} · 创建于 {expiry(review.metadata.created_at)} · 到期 {expiry(review.metadata.expires_at)}</small>}
    {(review.action === 'create' || review.action === 'restore') && inventory.auto_snapshot_on_idle && allows(review.profile, 'snapshot') &&
      <aside>
        <label className="sb-opt-in">
          <input type="checkbox" disabled={busy} checked={autoSnapshot} onChange={e => setAutoSnapshot(e.target.checked)} />
          空闲回收前自动创建快照
        </label>
        <small>仅对本次新建的沙箱生效。请勿将密钥等敏感文件放入 /work。暂停、主动销毁、执行超时、网关退出或配额已满时不会自动保存。</small>
      </aside>}
    {review.action === 'tree' && <p>将在此显示项目中的文件路径。</p>}
    {review.action === 'snapshot' && <p>将 /work 中的项目文件保存为快照，有效期内可在其他授权节点恢复。请先移除密钥和敏感文件。</p>}
    {review.action === 'import_zip' && <>
      <p>压缩包 · {review.file.name} · {review.file.size} 字节</p>
      <p className="sb-danger">将合并到 /work 并覆盖同名文件。请先检查压缩包内容，按需备份现有文件。</p>
    </>}
    {review.action === 'export_zip' && <p>将 /work 中的项目文件打包为 ZIP 并提供下载。请确认文件可以导出。</p>}
    {review.action === 'browser' && <BrowserReview command={review.command} frame={frame} />}
    {'filename' in review && <p>文件 · /work/{review.filename}</p>}
    {review.action === 'read_file' && <p>确认后将读取文本并在此显示。请先核对文件名和访问权限。</p>}
    {review.action === 'write_file' && <>
      {hasProjectWorkspace(review.profile) ? <p className="sb-danger">保存将覆盖同名文件。请核对路径和完整内容。</p>
        : <p>只创建新文件，不覆盖同名文件。请核对以下内容。</p>}
      <pre aria-label="待写入内容">{review.text || '（空文件）'}</pre>
    </>}
    <footer>
      <button type="button" disabled={busy} onClick={() => prepare()}>返回编辑</button>
      <button type="button" disabled={busy} className={review.action === 'destroy' || review.action === 'delete_snapshot' ? 'sb-danger' : 'sb-primary'} onClick={() => void confirm()}>
        {busy ? '正在处理…' : '确认' + confirmLabel[review.action]}
      </button>
    </footer>
  </article>

  return <>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {output && <Output {...output} linked={!!task} />}
    <header>
      {readError ? <p role="alert">{readError}</p> : inventory ? <Capacity inventory={inventory} />
        : <p role="status">正在读取沙箱…</p>}
      <button type="button" disabled={!readError && !inventory} onClick={reload}>刷新</button>
    </header>
    {inventory && <>
      <nav aria-label="沙箱类型">
        <button type="button" aria-pressed={!persistent} onClick={() => setPersistent(false)}>临时沙箱</button>
        <button type="button" aria-pressed={persistent} onClick={() => setPersistent(true)}>常驻沙箱</button>
      </nav>
      <small>{persistent ? '可写环境可保留 /work 中的文件。空闲 ' + inventory.idle_seconds + ' 秒或执行超时将自动清理。最长保留 24 小时（含预热时间）。' : '每次运行都使用独立环境，结束后自动销毁，工作文件不会保留。'}</small>
      {atCapacity && <p role="status">资源池已满，可选择空闲的常驻沙箱或稍后刷新。</p>}
      {noGpu && <p role="status">空闲 GPU 数量不足，请选择其他模板或资源池。</p>}
      <div className="sb-row">
        <label>{persistent ? '新建环境' : '运行环境'}
          <select aria-label={persistent ? '新建环境' : '运行环境'} value={profile?.id ?? ''} disabled={!inventory.profiles.length} onChange={e => {
            resetChoice()
            setProfileId(e.target.value)
            const choice = inventory.profiles.find(p => p.id === e.target.value)
            if (choice && !allows(choice, 'temporary') && allows(choice, 'create')) setPersistent(true)
          }}>
            <option value="" disabled>{inventory.profiles.length ? '选择运行环境' : '暂无可用环境'}</option>
            {inventory.profiles.map(p => <option key={p.id} value={p.id}>{profileLabel(p)}</option>)}
          </select>
        </label>
        {persistent && <button type="button" disabled={!profile || !allows(profile, 'create') || atCapacity || noGpu} onClick={() => profile && prepare({ action: 'create', profile })}>创建常驻沙箱</button>}
      </div>
      {profile && !resident && <Policy profile={profile} timeout={inventory.timeout_seconds} />}
      {persistent && <>
        {profile && (allows(profile, 'snapshot') || allows(profile, 'restore')) && <>
          <button type="button" aria-expanded={browsing === profile.id}
            onClick={() => setBrowsing(browsing === profile.id ? '' : profile.id)}>
            {browsing === profile.id ? '收起项目快照' : '管理项目快照'} · {profile.id}
          </button>
          {browsing === profile.id && <SnapshotBrowser key={profile.id} pool={pool.id} profile={profile.id}
            load={listSnapshots} canDelete={allows(profile, 'delete_snapshot')} canRestore={allows(profile, 'restore')}
            noCapacity={!!atCapacity || noGpu} review={(metadata, action) => prepare(action === 'restore'
              ? { action, profile, snapshot: metadata.snapshot, metadata } : { action, profile, metadata })} />}
        </>}
        {profile && allows(profile, 'restore') && <div className="sb-row">
          <label>项目快照编号<input aria-label="项目快照编号" placeholder="snap-…" value={snapshot} onChange={e => setSnapshot(e.target.value.trim())} /></label>
          <button type="button" disabled={!isSnapshot(snapshot) || atCapacity || noGpu}
            onClick={() => prepare({ action: 'restore', profile, snapshot })}>从快照恢复</button>
        </div>}
        <div className="sb-row">
          <label>目标沙箱
            <select aria-label="目标沙箱" value={resident?.id ?? ''} disabled={!inventory.residents.length} onChange={e => {
              const target = inventory.residents.find(item => item.id === e.target.value)
              if (target) { setProfileId(target.profile); resetChoice() }
              selectResident(e.target.value)
            }}>
              <option value="">{inventory.residents.length ? '选择已有常驻沙箱' : '暂无常驻沙箱'}</option>
              {inventory.residents.map(r => <option key={r.id} value={r.id}>{residentLabel(r)}</option>)}
            </select>
          </label>
          {resident && runProfile && allows(runProfile, paused ? 'resume' : 'pause') &&
            <button type="button" disabled={!ready && !paused} onClick={() => prepare({ action: paused ? 'resume' : 'pause', resident, profile: runProfile })}>
              {paused ? '恢复' : '暂停'}
            </button>}
          <button type="button" className="sb-danger" disabled={!runProfile || !allows(runProfile, 'destroy') || (!ready && !paused)}
            onClick={() => resident && runProfile && prepare({ action: 'destroy', resident, profile: runProfile })}>销毁常驻沙箱</button>
        </div>
        {resident && (ready || paused) && <ResidentExpiry end={resident.expires_at} paused={paused} auto={!!resident.auto_snapshot}
          canSave={!!runProfile && allows(runProfile, 'snapshot')} />}
        {resident && (runProfile ? <Policy profile={runProfile} timeout={inventory.timeout_seconds} /> : <p role="alert">此沙箱的运行环境已不可用。</p>)}
        {resident && runProfile && ready && allows(runProfile, 'browser') &&
          <BrowserWorkspace hosts={runProfile.browser_hosts ?? []} frame={frame} draft={draft}
            prepare={command => { setDraft(command); prepare({ action: 'browser', command, resident, profile: runProfile }) }} />}
        {resident && runProfile && ready && project && (['tree', 'import_zip', 'export_zip', 'snapshot'] as const).some(a => allows(runProfile, a)) &&
          <ProjectTools allows={a => allows(runProfile, a)} files={files} archive={archive}
            selectPath={path => { setFilename(path); setFile(undefined) }}
            prepare={command => prepare({ ...command, resident, profile: runProfile })} />}
        {resident && runProfile && ready && (canRead || canWrite) && <aside className="sb-files">
          <strong>{project ? '编辑项目文件' : '工作区文件 · /work'}</strong>
          <div className="sb-row">
            <label>文件名<input aria-label="文件名" placeholder={project ? 'src/main.py' : 'data.txt'} value={filename} onChange={e => { setFilename(e.target.value); setFile(undefined) }} /></label>
            {canRead && <button type="button" disabled={!validFile}
              onClick={() => prepare({ action: 'read_file', resident, profile: runProfile, filename })}>读取文件</button>}
          </div>
          {filename && !validFile && <p role="alert">{project ? '请使用有效相对路径，最多 24 层、384 字节，禁止空段及上级目录。' : '文件名限 1 至 96 个字符，以英文字母或数字开头，仅可使用字母、数字、点、下划线和短横线。'}</p>}
          {file?.id === resident.id && <div><small>已读取 · /work/{file.filename}</small>
            <pre aria-label="文件内容">{file.text || '（空文件）'}</pre>
            {project && canWrite && <button type="button" onClick={() => setText(file.text)}>将文件内容带入编辑器</button>}
          </div>}
          {canWrite && <>
            <label>{project ? '编辑内容' : '新文件内容'}<textarea rows={project ? 7 : 3} aria-label={project ? '编辑内容' : '新文件内容'} value={text} spellCheck={false}
              onChange={e => setText(e.target.value)} placeholder={project ? '输入要保存的完整文件内容' : '仅可新建文本文件，不覆盖已有文件'} /></label>
            <footer>
              {validText ? <small>{fileBytes} / 32768 字节 · {project ? '同名覆盖' : '仅新建'}</small> : <p role="alert">文件内容不能超过 32 KiB 或包含空字符。</p>}
              <button type="button" disabled={!validFile || !validText}
                onClick={() => prepare({ action: 'write_file', resident, profile: runProfile, filename, text })}>{project ? '保存文件' : '新建文件'}</button>
            </footer>
          </>}
        </aside>}
      </>}
      {runProfile?.language === 'browser' && !allows(runProfile, persistent ? 'run' : 'temporary') ? null : <>
      <label>代码{runProfile ? ' · ' + profileLabel(runProfile) : ''}
        <textarea aria-label="代码" rows={7} value={code} onChange={e => setCode(e.target.value)} placeholder="在此输入已核对的代码" spellCheck={false} />
      </label>
      <footer>
        {bytes > 32768 ? <p role="alert">代码超过 32 KiB，请精简。</p> : <small>{bytes} / 32768 字节</small>}
        <button type="button" disabled={!canRun} className="sb-primary" onClick={() => {
          if (runProfile && canRun) prepare({ action: 'run', profile: runProfile, code, ...(persistent && resident && { resident }) })
        }}>运行代码</button>
      </footer>
      </>}
    </>}
  </>
}

function Output({ result, target, linked }: { result: RunResult; target: string; linked: boolean }) {
  const [copied, setCopied] = useState('')
  const text = ['退出码 ' + result.exit_code, result.truncated && '输出已截断',
    result.stdout && 'stdout\n' + result.stdout, result.stderr && 'stderr\n' + result.stderr].filter(Boolean).join('\n')
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(linked ? '已复制。返回任务后，请手动粘贴到处理结果并核对。' : '已复制结果。')
    } catch { setCopied('无法访问剪贴板，请选中下方结果手动复制。') }
  }
  return <aside>
    <header><strong>执行结果 · {target}</strong><button type="button" onClick={() => void copy()}>复制结果</button></header>
    <small>{result.prewarmed ? '预热环境' : result.reused ? '复用常驻沙箱' : '冷启动'} · 启动 {result.startup_ms} ms · 执行 {result.execution_ms} ms</small>
    {copied && <p role="status">{copied}</p>}
    <pre aria-label="执行结果">{text}</pre>
  </aside>
}
