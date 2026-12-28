/**
 * 引擎注册表：每个 Agent 引擎怎么启动（命令、参数、环境）、走哪种协议、怎么探测能力。
 *
 * - `acp`：引擎本身（或官方适配器）说 ACP，直接 stdio JSON-RPC。
 * - `codex-app-server`：Codex 只有 `codex app-server`（自有 JSON-RPC），由 codex-bridge.ts 转成 ACP。
 *
 * 命令解析只在宿主侧做；注册表下发给浏览器时去掉路径与环境（见 publicEngine）。
 * 可执行文件查找沿用桌面端 dev_agents.rs 的约定目录（~/.local/bin、Homebrew、NVM、Codex.app）。
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { ADDITIONAL_ENGINES } from './additional-engines.ts'
import { toolConfigModel, type ToolConfigModel } from './tool-config-model.ts'

export type EngineProtocol = 'acp' | 'codex-app-server'

export interface EngineDefinition {
  manifest?: import('../../../shared/seam-contracts/adapter-manifest.ts').AdapterManifest
  id: string
  label: string
  protocol: EngineProtocol
  /** 候选命令，按序尝试；首个能找到的生效 */
  commands: Array<{ bin: string; args: string[]; requiredFile?: string }>
  /** 额外环境变量（不覆盖宿主已有同名变量，除非 overrideEnv） */
  env?: Record<string, string>
  /** 从宿主环境里剔除的变量（如把桌面端 PG/Redis 地址挡在引擎外） */
  envRemove?: string[]
  /** 子 Agent 树上显示的 provider 名 */
  provider: string
  /** 引擎需要的登录方式说明，探测失败时提示 */
  authHint?: string
  homepage?: string
  integration?: 'native' | 'community-adapter'
  /** Some native clients require this handshake even when the CLI is already logged in. */
  authMethod?: string
}

const workBuddyCLI = '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli'

function cliEngine(id: string, label: string, bin: string, args: string[]): EngineDefinition {
  return { id, label, provider: id, protocol: 'acp', commands: [{ bin, args }] }
}

export const BUILTIN_ENGINES: readonly EngineDefinition[] = [
  {
    id: 'claude-code', label: 'Claude Code', protocol: 'acp', provider: 'claude-code',
    // ACP 维护的适配器优先；兼容旧命令，按需安装固定到联调验证版本。
    commands: [
      { bin: 'claude-agent-acp', args: [] },
      { bin: 'claude-code-acp', args: [] },
      { bin: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp@0.113.0'] },
    ],
    authHint: '需要先在终端执行 claude 完成登录，或设置 ANTHROPIC_API_KEY',
    // cc-switch 等切换工具把当前选择写进 ~/.claude/settings.json；但宿主（dsh-node 常驻进程）
    // 若在某次终端会话里残留过 ANTHROPIC_MODEL / ANTHROPIC_DEFAULT_*_MODEL 这类环境变量导出
    // （cc-switch 官方文档点名的"环境变量覆盖配置文件"陷阱），这些变量会被 engineEnv 原样继承
    // 并下发给每一个新建的 claude 子进程，导致新会话里显示/实际使用的模型始终是旧值，跟
    // cc-switch 当前切换的模型不一致——且重启宿主前永远复现。只清掉"选模型"相关变量，不碰
    // ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN，避免影响 authHint 里
    // 文档化的纯环境变量登录方式。
    envRemove: ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL'],
  },
  {
    id: 'codex', label: 'Codex', protocol: 'codex-app-server', provider: 'codex',
    commands: [{ bin: 'codex', args: ['app-server'] }],
    authHint: '需要先执行 codex login',
  },
  {
    id: 'codex-acp', label: 'Codex（ACP 适配器）', protocol: 'acp', provider: 'codex',
    homepage: 'https://github.com/agentclientprotocol/codex-acp',
    commands: [{ bin: 'codex-acp', args: [] }],
    authHint: '需要先执行 codex login',
  },
  {
    id: 'gemini', label: 'Gemini CLI', protocol: 'acp', provider: 'gemini',
    commands: [{ bin: 'gemini', args: ['--experimental-acp'] }],
    authHint: '需要先在终端执行 gemini 完成登录',
  },
  {
    id: 'workbuddy', label: 'WorkBuddy', protocol: 'acp', provider: 'workbuddy',
    // WorkBuddy 的 lite bundle 只在服务模式启动 ACP；单独 --acp 会正常退出而不握手。
    commands: [{ bin: `${workBuddyCLI}/bin/codebuddy`, args: ['--acp', '--serve'], requiredFile: `${workBuddyCLI}/dist/codebuddy-lite-wb.mjs` }],
    env: { CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1' },
    homepage: 'https://www.workbuddy.cn/',
    authHint: '使用 macOS 桌面应用自带的工具。安装后请打开 WorkBuddy 登录。',
  },
  cliEngine('codebuddy', 'Tencent CodeBuddy Code', 'codebuddy', ['--acp']),
  cliEngine('trae', 'TRAE CLI', 'traecli', ['--acp']),
  cliEngine('kiro', 'Kiro CLI', 'kiro-cli', ['acp']),
  cliEngine('github-copilot', 'GitHub Copilot CLI', 'copilot', ['--acp', '--stdio']),
  cliEngine('opencode', 'OpenCode', 'opencode', ['acp']),
  cliEngine('qwen-code', 'Qwen Code', 'qwen', ['--acp']),
  ...ADDITIONAL_ENGINES,
].map(engine => ['claude-code', 'codex', 'codex-acp', 'gemini'].includes(engine.id) ? { ...engine,
  manifest: { id: engine.id, version: 'unknown', protocol: engine.protocol as EngineProtocol, acpVersions: [1], capabilities: { codeEdit: true } },
} as EngineDefinition : engine as EngineDefinition)

export const ENGINE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u

export interface ResolvedEngine { definition: EngineDefinition; bin: string; args: string[] }

export interface EngineProbe {
  adapterCapabilities?: import('../../../shared/seam-contracts/adapter-manifest.ts').AdapterManifest['capabilities']
  rateLimits?: import('../../../shared/seam-contracts/adapter-manifest.ts').AdapterManifest['rateLimits']
  launchKind?: 'installed' | 'on-demand'
  id: string
  label: string
  protocol: EngineProtocol
  available: boolean
  /** 不可用原因（未安装 / 被配置禁用） */
  reason?: string
  /** 握手后得到的能力；未握手时为空 */
  capabilities?: { loadSession: boolean; image: boolean; embeddedContext: boolean; mcpHttp: boolean }
  agentVersion?: string
  authHint?: string
  homepage?: string
  integration?: 'native' | 'community-adapter'
  /** 工具自身配置（cc-switch 等切换工具写入）声明的当前模型；只读，用于解释实际会用哪个模型 */
  configModel?: ToolConfigModel
}

export interface LookupOptions {
  pathEnv?: string; home?: string; extraDirs?: string[]; isExecutable?: (file: string) => boolean; isFile?: (file: string) => boolean
  managed?: (engineId: string) => { bin: string; args: string[]; pathDir?: string } | { error: string } | undefined
}

function isRegularFile(file: string): boolean {
  try { return statSync(file).isFile() } catch { return false }
}

function defaultExecutable(file: string): boolean {
  try { const s = statSync(file); return s.isFile() && (process.platform === 'win32' || (s.mode & 0o111) !== 0) } catch { return false }
}

/** 与 dev_agents.rs::installed 同一套目录顺序，再补 PATH。 */
export function searchDirs(bin: string, options: LookupOptions = {}): string[] {
  const dirs: string[] = []
  const home = options.home ?? process.env.HOME
  if (home && isAbsolute(home)) {
    dirs.push(join(home, '.local/bin'))
    if (bin === 'mcode') dirs.push(join(home, '.minimax-code/bin'))
    if (bin === 'omp' || bin === 'bun') dirs.push(join(home, '.bun/bin'))
    if (bin === 'grok') dirs.push(join(home, '.grok/bin'))
    if (bin === 'agy.exe') dirs.push(join(home, 'AppData/Local/agy/bin'))
  }
  dirs.push('/opt/homebrew/bin', '/usr/local/bin')
  if (home && isAbsolute(home)) {
    const root = join(home, '.nvm/versions/node')
    try {
      const versions = readdirSync(root).filter(v => /^v\d+\.\d+\.\d+$/u.test(v))
        .sort((a, b) => compareVersion(b.slice(1), a.slice(1)))
      for (const v of versions) dirs.push(join(root, v, 'bin'))
    } catch { /* 无 NVM */ }
  }
  if (bin === 'codex' || bin === 'codex-acp') {
    dirs.push('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS', '/Applications/Codex.app/Contents/Resources')
  }
  for (const d of (options.pathEnv ?? process.env.PATH ?? '').split(delimiter)) if (d && isAbsolute(d)) dirs.push(d)
  dirs.push(...(options.extraDirs ?? []))
  return [...new Set(dirs)]
}

function compareVersion(a: string, b: string): number {
  const pa = a.split('.').map(Number); const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0)
  return 0
}

export function findExecutable(bin: string, options: LookupOptions = {}): string | undefined {
  const check = options.isExecutable ?? defaultExecutable
  if (isAbsolute(bin)) return check(bin) ? bin : undefined
  if (bin.includes('/') || bin.includes('\\')) return undefined
  for (const dir of searchDirs(bin, options)) {
    const file = join(dir, bin)
    if (check(file)) return file
  }
  return undefined
}

export class EngineRegistry {
  private readonly engines = new Map<string, EngineDefinition>()
  private readonly discovered = new Set<string>()
  constructor(definitions: readonly EngineDefinition[] = BUILTIN_ENGINES, private readonly disabled: ReadonlySet<string> = new Set(), private readonly lookup: LookupOptions = {}) {
    for (const d of definitions) this.register(d)
  }
  register(definition: EngineDefinition): void {
    if (!ENGINE_ID.test(definition.id)) throw new Error(`非法引擎 id：${definition.id}`)
    if (definition.commands.length === 0) throw new Error(`引擎 ${definition.id} 没有候选命令`)
    this.engines.set(definition.id, definition)
  }
  replaceDiscovered(definitions: EngineDefinition[]): void {
    for (const definition of definitions) if (this.engines.has(definition.id) && !this.discovered.has(definition.id)) throw new Error(`CLI agent cannot replace built-in engine ${definition.id}`)
    for (const id of this.discovered) this.engines.delete(id)
    this.discovered.clear()
    for (const definition of definitions) { this.register(definition); this.discovered.add(definition.id) }
  }
  // Keep the previous external dsh adapter resolvable for existing sessions.
  // New conversations use the host's built-in DeepSeek Harness.
  list(): EngineDefinition[] { return [...this.engines.values()].filter(engine => engine.id !== 'deepseek-harness') }
  get(id: string): EngineDefinition | undefined { return this.engines.get(id) }

  resolve(id: string): ResolvedEngine | { error: string } {
    const definition = this.engines.get(id)
    if (definition === undefined) return { error: `未知引擎：${id}` }
    if (this.disabled.has(id)) return { error: `引擎 ${id} 已被配置禁用` }
    const managed = this.lookup.managed?.(id)
    if (managed) {
      if ('error' in managed) return managed
      // Desktop launches may have no Node on PATH. Reuse the host runtime and managed companions.
      const env = { ...definition.env, PATH: [managed.pathDir ?? dirname(managed.bin), dirname(process.execPath), definition.env?.PATH ?? process.env.PATH].filter(Boolean).join(delimiter) }
      return this.resolved({ ...definition, env }, managed.bin, [...managed.args, ...definition.commands[0]!.args])
    }
    for (const c of definition.commands) {
      if (c.requiredFile && !(this.lookup.isFile ?? isRegularFile)(c.requiredFile)) continue
      const bin = findExecutable(c.bin, this.lookup)
      if (bin && id === 'pi') {
        const pi = findExecutable('pi', { ...this.lookup, extraDirs: [...(this.lookup.extraDirs ?? []), dirname(bin)] })
        if (!pi) return { error: '已检测到 pi-acp，仍需安装 Pi CLI。' }
        const PATH = [dirname(pi), definition.env?.PATH ?? process.env.PATH].filter(Boolean).join(delimiter)
        return this.resolved({ ...definition, env: { ...definition.env, PATH } }, bin, [...c.args])
      }
      if (bin) return this.resolved(definition, bin, [...c.args])
    }
    return { error: `未找到 ${definition.label} 的启动入口（${definition.commands.map(c => c.requiredFile ? definition.label : c.bin).join(' / ')}）` }
  }

  private resolved(definition: EngineDefinition, bin: string, args: string[]): ResolvedEngine {
    if (definition.id === 'claude-code' && !definition.env?.CLAUDE_CODE_EXECUTABLE && !process.env.CLAUDE_CODE_EXECUTABLE) {
      // Match the CLI the user configured and logged into, rather than a different SDK-bundled CLI.
      // Also search the resolved adapter's own directory: for a Lumo-managed npm install (see
      // ManagedCliTools / CLI_RECIPES), the real `claude` CLI is installed as a companion
      // package there, not on the system PATH. Without this, the override below can silently
      // find nothing (or the wrong `claude`), and the model shown here falls back to whatever
      // the adapter bundles by default instead of the CLI the user actually configured/switched
      // (e.g. via cc-switch).
      const claude = findExecutable('claude', { ...this.lookup, extraDirs: [...(this.lookup.extraDirs ?? []), dirname(bin)] })
      if (claude) definition = { ...definition, env: { ...definition.env, CLAUDE_CODE_EXECUTABLE: claude } }
    }
    return { definition, bin, args }
  }

  /** 静态探测：只看可执行文件是否存在；握手探测由 EngineHost.probe 做 */
  probeStatic(): EngineProbe[] {
    return this.list().map(d => {
      const r = this.resolve(d.id)
      const configModel = toolConfigModel(d.id, this.lookup.home ?? process.env.HOME)
      return { ...(d.manifest ? { adapterCapabilities: { ...d.manifest.capabilities }, ...(d.manifest.rateLimits ? { rateLimits: { ...d.manifest.rateLimits } } : {}) } : {}), id: d.id, label: d.label, protocol: d.protocol, available: !('error' in r), ...(!('error' in r) ? { launchKind: r.args.includes('-y') ? 'on-demand' as const : 'installed' as const } : {}), ...('error' in r ? { reason: r.error } : {}), ...(d.authHint ? { authHint: d.authHint } : {}), ...(d.homepage ? { homepage: d.homepage } : {}), ...(d.integration ? { integration: d.integration } : {}), ...(configModel ? { configModel } : {}) }
    })
  }
}

/** 构造子进程环境：继承宿主 → 删 envRemove → 合并 env。 */
export function engineEnv(definition: EngineDefinition, base: NodeJS.ProcessEnv = process.env, binDir?: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(base)) if (typeof v === 'string') env[k] = v
  for (const k of DEFAULT_ENV_REMOVE) delete env[k]
  for (const k of definition.envRemove ?? []) delete env[k]
  Object.assign(env, definition.env ?? {})
  // GUI hosts need not inherit a shell PATH. Every Node shebang must find the running host's Node.
  const systemDirs = process.platform === 'win32' ? [] : ['/usr/bin', '/bin', '/usr/sbin', '/sbin']
  env.PATH = [...new Set([binDir, dirname(process.execPath), ...((env.PATH ?? '').split(delimiter)), ...systemDirs].filter(Boolean))].join(delimiter)
  return env
}

/** 平台内部的中间件凭据不进引擎（与桌面端 spawn worker 时的 env_remove 一致）。 */
export const DEFAULT_ENV_REMOVE = [
  'GH_ENTERPRISE_TOKEN', 'GITLAB_SELF_HOSTED_TOKEN', 'ZENTAO_TOKEN', 'ZADIG_TOKEN', 'K8S_TOKEN', 'DOCKER_TOKEN',
  'LINEAR_API_KEY', 'LINEAR_SERVER_API_KEY', 'JIRA_EMAIL', 'JIRA_API_TOKEN', 'JIRA_PERSONAL_ACCESS_TOKEN',
  'LUMO_PROJECT_REPOSITORIES', 'LUMO_PROJECT_CANDIDATES', 'LUMO_LLM_CAPACITY_SECRET',
  'LUMO_CONTROL_PLANE_TOKEN', 'LUMO_ADAPTER_REGISTRY_URL', 'LUMO_CLI_AGENT_GATEWAY_URL', 'LUMO_PG_DSN',
  'LUMO_REDIS_URL', 'LUMO_NACOS_ADDR', 'LUMO_MINIO_ENDPOINT', 'LUMO_CONNECTOR_GATEWAY_URL', 'LUMO_DESKTOP_HANDOFF_FILE',
]

export function exists(path: string): boolean { return existsSync(path) }
