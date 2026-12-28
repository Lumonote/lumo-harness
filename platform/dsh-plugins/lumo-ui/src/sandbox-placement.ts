// Only score inventories already filtered by the caller's pool, project,
// role and action grants. No user prompt leaves this process for placement.
export interface SandboxCandidate {
  pool: string
  profile: string
  language: string
  backend: string
  actions: readonly string[]
  used: number
  capacity: number
  warm: number
  gpus: number
  network?: string | undefined
  browserHosts?: readonly string[] | undefined
  isolation?: string | undefined
}

function workload(task: string): string | undefined {
  if (/\b(?:gpu|cuda|nvidia|pytorch|torch|tensorflow|cudnn|vram)\b|显卡|显存|深度学习|训练模型|模型训练|模型微调/u.test(task)) return 'gpu'
  if (/浏览器|打开网页|页面截图|网页截图|点击|交互式网页|渲染|https?:\/\/|\b(?:browser|chromium|playwright|screenshot|click|e2e)\b/u.test(task)) return 'browser'
  if (/项目|工作区|代码库|仓库|快照|编译|构建|单元测试|多文件|\b(?:project|workspace|repo|repository|build|compile|pytest|vitest|cargo|cmake|makefile|npm|pnpm|yarn|go test|zip)\b/u.test(task)) return 'project'
  if (/html|网页结构/u.test(task)) return 'html-check'
  if (/sqlite|\bsql\b|select\s+.+\s+from/u.test(task)) return 'sql'
  if (/\b(?:wat|wasm|webassembly)\b/u.test(task)) return 'wat'
  if (/python|\.py\b|\bprint\(|\bpandas\b|\bnumpy\b/u.test(task)) return /静态|语法|syntax|lint/u.test(task) ? 'python-check' : 'python'
  if (/\b(?:javascript|node|js)\b|console\.log/u.test(task)) return 'node'
  if (/\b(?:shell|bash|sh)\b|命令行/u.test(task)) return 'shell'
  return undefined
}

export function recommendSandbox(task: string, candidates: readonly SandboxCandidate[], intent?: 'create' | 'temporary' | 'restore') {
  const text = task.toLowerCase()
  const language = workload(text)
  if (!language || (language === 'browser' && /https?:\/\//u.test(text) && !/https?:\/\/[a-z0-9.-]/u.test(text))) return null
  const backend = /\b(?:k8s|kubernetes)\b|原生集群/u.test(text) ? 'kubernetes' : /\bdocker\b/u.test(text) ? 'docker' : ''
  const requested = intent ?? (/常驻|持久|驻留|\b(?:persistent|resident)\b/u.test(text) ? 'create'
    : /临时|一次性|\b(?:temporary|one-shot)\b/u.test(text) ? 'temporary' : undefined)
  const url = language === 'browser' ? text.match(/https?:\/\/[a-z0-9.:-]+/u)?.[0] : undefined
  const host = url ? URL.parse(url)?.host : undefined
  const devices = Number(text.match(/(\d+)\s*(?:张|块)?\s*(?:gpu|显卡)/u)?.[1] ?? 1)
  const ranked: Array<{ item: SandboxCandidate; score: number }> = []
  for (const item of candidates) {
    if (item.language !== language || (backend && backend !== item.backend)) continue
    if (!Number.isInteger(item.capacity) || item.capacity < 1 || !Number.isInteger(item.used) ||
        item.used < 0 || item.used > item.capacity || (item.used === item.capacity && !item.warm)) continue
    const can = (action: string) => item.actions.includes(action)
    if (requested ? !can(requested) : !can('create') && !can('temporary')) continue
    if (language === 'browser') {
      if (!can('browser') || !can('create')) continue
      const port = url?.startsWith('https:') ? '443' : '80'
      if (url && (!host || !item.browserHosts?.some(entry => entry === host || entry === host + ':' + port))) continue
    }
    if (language === 'gpu' && (!Number.isInteger(item.gpus) || item.gpus < devices || !item.gpus)) continue
    if (/恢复快照|从快照|restore snapshot/u.test(text) && !can('restore')) continue
    if (/(?:创建|保存).{0,8}快照|save snapshot/u.test(text) && !can('snapshot')) continue
    if (/导入.{0,6}(?:zip|项目|工作区)|import zip/u.test(text) && !can('import_zip')) continue
    if (requested === 'restore' && !can('create')) continue
    if (language === 'project' && requested !== 'temporary' && requested !== 'restore' && (!can('create') || !can('run'))) continue
    // Prefer offline execution and the smallest sufficient GPU request. Then
    // favor clean prewarmed slots and load balance among comparable nodes.
    const score = (item.network === 'internal' && !host ? -500 : 0)
      - (language === 'gpu' ? 150 * (item.gpus - devices) : 0)
      + (item.warm > 0 ? 35 : 0) + 50 * (1 - item.used / item.capacity)
      + (item.isolation === 'kata' || item.isolation === 'gvisor' ? 5 : 0)
    ranked.push({ item, score })
  }
  ranked.sort((a, b) => b.score - a.score || a.item.pool.localeCompare(b.item.pool) || a.item.profile.localeCompare(b.item.profile))
  return ranked[0]?.item ?? null
}
