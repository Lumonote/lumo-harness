/** Host half: keep DSH's native Web shell and add a same-origin Lumo control API. */
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { handleRuntimeDiagnostics } from './runtime-diagnostics.ts'
import { handleOrganizationRoutes } from './organization-routes.ts'
import { handleTaskRoutes, type SessionLogQuerySeam } from './task-routes.ts'
import type { TaskSourceCredentials } from './task-source-profiles.ts'
import type { SourceOperations } from './task-source-operations.ts'
import { ownerRequest } from './local-owner.ts'
import { handleSandboxRoutes } from './sandbox-routes.ts'
import { installSandboxTools } from './sandbox-tools.ts'
import type { SandboxChat } from './sandbox-chat.ts'
import { handleTaskSources } from './task-source-routes.ts'
import { handleProjectRoutes, type ProjectBudgetService } from './project-routes.ts'
import { handleSkillCatalogRoutes } from './skill-catalog-routes.ts'
import { handleKnowledgeManagementRoutes, type KnowledgeQueryService, type OfficeToPdfService } from './knowledge-management-routes.ts'
import { safeID, knowledgeManagementStatus } from './knowledge-inputs.ts'
import { trustedWrite } from '../../user-auth/src/write-origin.ts'
import { registerCreativeLifecycle, type CreativeLifecycle } from './creative-lifecycle.ts'
import { handleCreativeLifecycleRoute } from './creative-lifecycle-routes.ts'
import { handleAutomationManagementRoute, type AutomationManagementService } from './automation-management-routes.ts'
import { handleWorktreeReviewRoute } from './worktree-review-routes.ts'
import type { WorktreeLeaseSeam } from '../../../shared/seam-contracts/worktree-lease.ts'
import { DiskDiffCommentStore } from '../../session-log/src/diff-comments.ts'
import { handleDiffReviewRoute } from './diff-review-routes.ts'
import { installDiffAnnotator } from '../../session-log/src/diff-annotator.ts'
import type { DiffAnnotator } from '../../../shared/seam-contracts/diff-attribution.ts'
import type { ObjectStoreService } from './library-services.ts'
import { handleCapabilityProgressRoutes } from './capability-progress-routes.ts'
import type { SkillRegistryService } from './acp-skills.ts'
import { dirname, join, resolve } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { assertIdentityConfiguration, IdentityAssertionError, resolveRequestIdentity, type RequestIdentity } from './identity.ts'
import { connectedServerRoute } from './connected-server-api.ts'
import type { AuthenticatedKnowledgeQuery } from '../../../shared/seam-contracts/knowledge.ts'
import { installWorkbenchRuntime, type ConnectedServers, type ConnectedProjects, type ConnectedRunners } from './workbench-runtime.ts'
import { threadReadRoute } from './thread-attention-routes.ts'
import type { AgentThreadReader } from './collaboration-threads.ts'
import { lumoBootThemeInjection } from './boot-theme.ts'
import { registerDesktopHandoff } from './desktop-handoff.ts'
import { registerHostFeatureRoutes } from './host-feature-routes.ts'
import type { TeamQualityService } from './team-quality-routes.ts'
import { handleAsksRoute } from './asks-api.ts'
import { handleDeviceRoutes, installDeviceActions } from './device-wiring.ts'
import { createRemoteHosts, handleRemoteHostsRoute, type RemoteHostsService } from './remote-hosts-api.ts'
import { handleRunTreeRoute, type RunTreeStore } from './run-tree-api.ts'
import { handleMemorySyncRoute } from './memory-sync-proxy.ts'
import { handleAcpRoute, type AcpEngines } from '../../acp-engines/src/embed.ts'
import { sharedToolsFor } from './dual-plugins-api.ts'
import { handleDualRoute, type DualHost } from '../../dual-plugins/src/index.ts'
import { handleSkillHubRoute } from './skillhub-routes.ts'
import { registerSkillHubRuntime, type SkillHubRuntime } from './skillhub-runtime.ts'
import { LocalAssetStore } from './local-assets.ts'
import { identityHeaders, upstream, writeJson, readBody, readJson, safeRunID, isRealmAdmin, isPlatformAdmin, requireClusterReady, writeUpstream } from './http-runtime.ts'

/** 单机版 vault 知识源的运行态面（Local Desktop；未装配时面板走「未配置」引导）。 */
interface VaultService {
  status(): { vaultPath: string; mode: string; docCount: number; chunkCount: number; lastSyncAt: number | null; error: string | null }
  sync(): Promise<{ docs: number }>
}

export const name = 'lumo-platform-ui'
// Local Desktop only needs the native DSH Web server. Knowledge/governance/
// connector consumers are server-shape capabilities and are intentionally
// optional here so the local shell never pulls a control-plane dependency.
export const inject = ['webServer']

export interface Config {
  schedulerUrl: string
  projectsUrl: string
  flowsUrl: string
  connectorUrl: string
  governanceUrl: string
  collaboratorUrl?: string
  registryUrl: string
  llmGatewayUrl?: string
  usageLedgerUrl?: string
  edgeGatewayUrl?: string
  terminalGatewayUrl?: string
  /** 会话控制面（§8.4.3 的 Session Console 后端）。空串 = 本部署没接线，控制台面返回 503。 */
  sessionControlUrl: string
  realm: string
  userId: string
  roles: string[]
  projectId: string
  deptId: string
  controlPlaneToken: string
  identityAssertionSecret: string
  timeoutMs: number
  deploymentMode: 'local' | 'standalone' | 'cluster'
  storageBackend: 'sqlite' | 'postgres'
  middleware: string[]
  clusterStatus: string
  plugins: PluginSummary[]
  /** 桌面壳指定的握手文件：装配完成后写入带 token 的 Web 入口；空串表示不是桌面形态。 */
  desktopHandoffFile: string
  /** SkillHub 目录索引文件（可空，缺失时回退到内置 seed）。 */
  skillhubCatalogFile: string
  /** SkillHub 已安装记录文件（工作区拥有的本地状态）。 */
  skillhubInstallFile: string
  /** SkillHub 技能安装根目录（仅在有 CLI 时使用）。 */
  skillhubRoot: string
  /** `skillhub` CLI 可执行名/路径；空串禁用 CLI 委派。 */
  skillhubCommand: string
  /** SkillHub API base URL. */
  skillhubApiBase: string
  /** skill-local snapshot file path. */
  skillhubSnapshotFile: string
}

export const Config: z<Config> = z.object({
  schedulerUrl: z.string(), projectsUrl: z.string(), flowsUrl: z.string(), connectorUrl: z.string(), governanceUrl: z.string(), registryUrl: z.string().default(''),
  collaboratorUrl: z.string().default(''),
  llmGatewayUrl: z.string().default(''), usageLedgerUrl: z.string().default(''),
  edgeGatewayUrl: z.string().default(''), terminalGatewayUrl: z.string().default(''),
  // 有缺省（空串）**不是**给 localhost 兜底：空串是「本部署没有这个服务」的显式标记，
  // 路由据此回 503。若这里放一个 http://127.0.0.1:8092 之类的值，一个没接线的部署会去
  // 连本机端口，症状变成「控制面连不上」——排查方向指向网络，而真实原因是这个部署没接线。
  // 同一条规矩见 `dsh-plugins/control` 的 LUMO_SESSION_CONTROL_URL。
  sessionControlUrl: z.string().default(''),
  realm: z.string(), userId: z.string(), roles: z.array(z.string()), projectId: z.string(), deptId: z.string(), controlPlaneToken: z.string(), identityAssertionSecret: z.string().default(''),
  timeoutMs: z.number().default(5000),
  deploymentMode: z.union(['local', 'standalone', 'cluster'] as const).default('standalone'),
  storageBackend: z.union(['sqlite', 'postgres'] as const).default('postgres'),
  middleware: z.array(z.string()).default([]),
  clusterStatus: z.string().default('not_ready'),
  plugins: z.array(z.object({
    id: z.string(), label: z.string(), description: z.string(),
    surface: z.union(['knowledge', 'skills', 'connectors', 'operations', 'account', 'market'] as const),
    kind: z.union(['runtime', 'governance'] as const),
  })).default([]),
  desktopHandoffFile: z.string().default(''),
  skillhubCatalogFile: z.string().default('.lumo/skillhub-catalog.json'),
  skillhubInstallFile: z.string().default('.lumo/skillhub-installs.json'),
  skillhubRoot: z.string().default('.lumo/skills'),
  skillhubCommand: z.string().default('skillhub'),
  skillhubApiBase: z.string().default('https://api.skillhub.cn'),
  skillhubSnapshotFile: z.string().default('.lumo/skill-snapshot.json'),
})

interface PluginSummary {
  id: string
  label: string
  description: string
  surface: 'knowledge' | 'skills' | 'connectors' | 'operations' | 'account' | 'market'
  kind: 'runtime' | 'governance'
}

async function overview(config: Config, identity: RequestIdentity, req: IncomingMessage): Promise<Record<string, unknown>> {
  if (config.deploymentMode === 'local') {
    return {
      generatedAt: new Date().toISOString(),
      deployment: {
        mode: 'local', label: '本地单机', storage: 'sqlite', middleware: [],
        distributed: false, desktop: true, clusterReady: false, clusterOnly: false,
      },
      services: {},
      cluster: { nodes: [] },
      projects: [],
      flows: [],
      connectors: [],
      plugins: config.plugins,
    }
  }
  const results = await Promise.all([
    upstream(config, identity, 'scheduler', '/healthz', req), upstream(config, identity, 'scheduler', '/v1/leader', req), upstream(config, identity, 'scheduler', '/v1/nodes', req),
    upstream(config, identity, 'projects', '/healthz', req), upstream(config, identity, 'projects', '/v1/projects', req),
    upstream(config, identity, 'flows', '/healthz', req), upstream(config, identity, 'flows', '/v1/flows', req),
    upstream(config, identity, 'connector', '/healthz', req), upstream(config, identity, 'connector', '/connectors', req),
    upstream(config, identity, 'governance', '/healthz', req),
    upstream(config, identity, 'registry', '/healthz', req),
    upstream(config, identity, 'session-control', '/healthz', req),
    upstream(config, identity, 'llm-gateway', '/healthz', req),
    upstream(config, identity, 'usage-ledger', '/healthz', req),
    upstream(config, identity, 'edge-gateway', '/healthz', req),
    upstream(config, identity, 'terminal-gateway', '/healthz', req),
  ])
  const [schedulerHealth, leader, nodes, projectsHealth, projects, flowsHealth, flows, connectorHealth, connectors, governanceHealth,
    registryHealth, sessionControlHealth, llmGatewayHealth, usageLedgerHealth, edgeGatewayHealth, terminalGatewayHealth] = results
  return {
    generatedAt: new Date().toISOString(),
    deployment: {
      mode: config.deploymentMode,
      label: config.deploymentMode === 'cluster' ? '服务器集群' : '服务器单例',
      storage: config.storageBackend,
      middleware: config.middleware,
      distributed: config.deploymentMode === 'cluster',
      desktop: false,
      clusterReady: config.deploymentMode === 'cluster' && config.clusterStatus.toLowerCase() === 'ready',
      clusterOnly: config.deploymentMode === 'cluster',
    },
    services: {
      scheduler: schedulerHealth, projects: projectsHealth, flows: flowsHealth, connector: connectorHealth,
      governance: governanceHealth, registry: registryHealth, 'session-control': sessionControlHealth,
      'llm-gateway': llmGatewayHealth, 'usage-ledger': usageLedgerHealth,
      'edge-gateway': edgeGatewayHealth, 'terminal-gateway': terminalGatewayHealth,
    },
    cluster: { leader: leader.data, nodes: (nodes.data as { nodes?: unknown[] } | null)?.nodes ?? [] },
    projects: (projects.data as { projects?: unknown[] } | null)?.projects ?? [],
    flows: (flows.data as { flows?: unknown[] } | null)?.flows ?? [],
    connectors: (connectors.data as { connectors?: unknown[] } | null)?.connectors ?? [],
    // The launcher passes its effective patch rows here. This is configuration
    // state, not a health assertion: service reachability stays in `services`.
    plugins: config.plugins,
  }
}

/**
 * `ctx.lumoAgentTeams` 里本服务用得上的那一部分。
 *
 * 声明成窄接口而不是 import 插件类型：两者都是 dsh 公开面（`ctx.provide('lumoAgentTeams')`），
 * 而窄接口让路由可以拿一个假服务直接测——本层唯一有风险的地方是「取哪些字段、怎么拼」，
 * 而不是「dsh 会不会按契约把它注进来」。
 */
interface AgentTeamsService {
  capabilitiesOrNull?(): { provider: { provider: string; kind: string; reason: string }; durableStore: boolean; durableCourier: boolean } | null
  list(): Promise<Array<{ id: string; name: string; topology: string; captainSessionId: string; realm?: string; ownerUserId?: string }>>
  status(teamId: string): Promise<{
    team: {
      id: string; name: string; topology: string; captainSessionId: string; realm?: string; ownerUserId?: string
      members: Array<{ name: string; role?: string; model?: string; provider: string; status: string; ownerUserId?: string }>
      tasks: Array<{ id: string; subject: string; status: string; assignee?: string; dependencies: string[] }>
    }
    progress: { total: number; pending: number; active: number; completed: number; failed: number; cancelled: number; ready: string[]; blocked: string[] }
    settled: boolean
  }>
}

export async function api(config: Config, knowledge: KnowledgeQueryService | undefined, skills: SkillRegistryService | undefined, sessionLogQuery: SessionLogQuerySeam | undefined, vault: VaultService | undefined, req: IncomingMessage, res: ServerResponse, skillhubRuntime?: SkillHubRuntime, agentTeams?: AgentTeamsService, objectStore?: ObjectStoreService, officeToPdf?: OfficeToPdfService, agentThreads?: AgentThreadReader, projectBudgets?: ProjectBudgetService, authenticatedKnowledge?: AuthenticatedKnowledgeQuery, quality?: TeamQualityService, diffAnnotator?: DiffAnnotator, worktreeLease?: WorktreeLeaseSeam, automationManagement?: AutomationManagementService, creativeLifecycle?: CreativeLifecycle, sourceCredentials?: TaskSourceCredentials, sourceOperations?: SourceOperations, sandboxChat?: SandboxChat): Promise<void> {
  const pathname = new URL(req.url ?? '/', 'http://lumo.local').pathname
  let identity: RequestIdentity
  try {
    identity = resolveRequestIdentity(req, config)
  } catch (error) {
    if (!(error instanceof IdentityAssertionError)) throw error
    writeJson(res, 401, { error: 'unauthorized' })
    return
  }
  if (await sandboxChat?.handle({ config, identity, req, res, pathname }, sourceOperations)) return
  if (await handleTaskSources({ config, identity, req, res, pathname }, undefined, sourceCredentials, sourceOperations)) return
  if (await handleDiffReviewRoute(req, res, identity, config, diffAnnotator)) return
  if (await handleWorktreeReviewRoute(req, res, identity, config, worktreeLease)) return
  if (await handleAutomationManagementRoute(req, res, identity, automationManagement)) return
  if (await handleCreativeLifecycleRoute(req, res, identity, config, creativeLifecycle)) return
  const localAssets = config.deploymentMode === 'local'
    ? new LocalAssetStore(join(dirname(resolve(config.skillhubInstallFile ?? '.lumo/skillhub-installs.json')), 'local-assets.json'), resolve(config.skillhubRoot ?? '.lumo/skills'))
    : undefined
  if (await connectedServerRoute(req, res, identity, { servers: connectedServers, projects: connectedProjects, runners: connectedRunners, readJson, readBody, engines: () => acpEngines?.host.probeStatic() ?? [] })) return
  if (await handleRuntimeDiagnostics(req, res, pathname, { config, identity, upstream, writeJson, objectStore, knowledge })) return
  if (req.method === 'GET' && pathname === '/lumo/api/overview') { writeJson(res, 200, await overview(config, identity, req)); return }

  if (req.method === 'GET' && pathname === '/lumo/api/capabilities') {
    writeJson(res, 200, {
      deploymentMode: config.deploymentMode,
      clusterReady: config.deploymentMode === 'cluster' && config.clusterStatus.toLowerCase() === 'ready',
      organization: config.deploymentMode === 'cluster' && config.clusterStatus.toLowerCase() === 'ready' && isRealmAdmin(identity),
      sharedRuntimeInstall: config.deploymentMode !== 'cluster' || isRealmAdmin(identity),
    })
    return
  }

  if (await handleCapabilityProgressRoutes(req, res, pathname, { config, identity, upstream, writeJson, writeUpstream, readBody, safeID, safeRunID, requireClusterReady, isPlatformAdmin, authenticatedKnowledge, quality })) return

  if (req.method === 'GET' && pathname === '/lumo/api/scheduler/clusters') {
    if (!isPlatformAdmin(identity)) { writeJson(res, 403, { error: '仅平台管理员可查看全局调度集群注册表' }); return }
    if (config.deploymentMode === 'local') { writeJson(res, 501, { error: '本地单机没有调度集群注册表' }); return }
    writeUpstream(res, await upstream(config, identity, 'scheduler', '/v1/clusters', req))
    return
  }

  if (req.method === 'GET' && pathname === '/lumo/api/ops/token-usage') {
    const platform = isPlatformAdmin(identity)
    if (!isRealmAdmin(identity) || !identity.realm?.trim()) { writeJson(res, 403, { error: '仅租户或平台管理员可查看用量' }); return }
    if (!platform && !requireClusterReady(config, res)) return
    if ((config.usageLedgerUrl ?? '').trim() === '') { writeJson(res, 503, { error: 'usage-ledger 服务未配置，暂时无法读取 Token 用量' }); return }
    const params = new URL(req.url ?? '/', 'http://lumo.local').searchParams
    const fromValues = params.getAll('from')
    const toValues = params.getAll('to')
    if (fromValues.length > 1 || toValues.length > 1) { writeJson(res, 400, { error: 'from 与 to 各只能提供一次' }); return }
    const validDate = (value: string | null): value is string => {
      if (value === null || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false
      const parsed = new Date(`${value}T00:00:00.000Z`)
      return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
    }
    const today = new Date().toISOString().slice(0, 10)
    const to = toValues[0] ?? today
    const toDate = validDate(to) ? new Date(`${to}T00:00:00.000Z`) : undefined
    const defaultFromDate = toDate === undefined ? undefined : new Date(toDate.getTime() - 6 * 24 * 60 * 60 * 1000)
    const from = fromValues[0] ?? defaultFromDate?.toISOString().slice(0, 10) ?? ''
    if (!validDate(from) || !validDate(to)) { writeJson(res, 400, { error: '日期必须使用有效的 YYYY-MM-DD 格式' }); return }
    const start = new Date(`${from}T00:00:00.000Z`).getTime()
    const end = new Date(`${to}T00:00:00.000Z`).getTime()
    const days = Math.floor((end - start) / (24 * 60 * 60 * 1000)) + 1
    if (days < 1 || days > 90) { writeJson(res, 400, { error: 'Token 用量查询范围需为 1–90 天' }); return }
    const query = new URLSearchParams({ from, to })
    const report = await upstream(config, identity, 'usage-ledger', `/v1/usage/tokens?${query.toString()}`, req)
    // During rolling upgrades an old ledger can only return platform totals.
    if (report.ok && !platform && (!report.data || typeof report.data !== 'object' || !('realm' in report.data) || report.data.realm !== identity.realm)) {
      writeJson(res, 503, { error: '台账服务尚未确认当前租户的用量范围' }); return
    }
    writeUpstream(res, report)
    return
  }

  if (req.method === 'GET' && pathname === '/lumo/api/registry/artifacts') {
    if (config.deploymentMode === 'local') {
      writeJson(res, 501, { error: '本地单机没有已连接的制品注册表；只能显示运行时配置，不能声明可发现制品。' })
      return
    }
    const query = new URL(req.url ?? '/', 'http://lumo.local').search
    writeUpstream(res, await upstream(config, identity, 'registry', `/v1/artifacts${query}`, req))
    return
  }
  const registryArtifact = pathname.match(/^\/lumo\/api\/registry\/artifacts\/([^/]+)$/u)
  if (req.method === 'GET' && registryArtifact !== null) {
    if (config.deploymentMode === 'local') {
      writeJson(res, 501, { error: '本地单机没有已连接的制品注册表，无法读取历史已发布版本。' })
      return
    }
    const artifactName = safeID(registryArtifact[1])
    if (artifactName === undefined) { writeJson(res, 400, { error: 'invalid artifact id' }); return }
    writeUpstream(res, await upstream(config, identity, 'registry', `/v1/artifacts/${encodeURIComponent(artifactName)}`, req))
    return
  }
  if (req.method === 'GET' && pathname === '/lumo/api/registry/installations') {
    if (config.deploymentMode === 'local') {
      writeJson(res, 501, { error: '本地单机没有 Provisioner 节点回报；不能声明制品已经部署。' })
      return
    }
    const query = new URL(req.url ?? '/', 'http://lumo.local').search
    writeUpstream(res, await upstream(config, identity, 'registry', `/v1/installations${query}`, req))
    return
  }
  const rollout = pathname.match(/^\/lumo\/api\/registry\/rollouts(?:\/([^/]+))?$/u)
  if (rollout !== null) {
    if (config.deploymentMode === 'local') {
      writeJson(res, 501, { error: '本地单机没有已连接的制品注册表，无法读取或更新部署期望状态。' })
      return
    }
    if (req.method === 'GET' && rollout[1] === undefined) {
      writeUpstream(res, await upstream(config, identity, 'registry', '/v1/rollouts/stable', req))
      return
    }
    const artifactName = rollout[1] === undefined ? undefined : safeID(rollout[1])
    if (req.method === 'GET' && artifactName !== undefined) {
      const nodeID = new URL(req.url ?? '/', 'http://lumo.local').searchParams.get('node_id')
      if (nodeID !== null && safeID(nodeID) === undefined) { writeJson(res, 400, { error: 'invalid node id' }); return }
      const query = nodeID === null ? '' : `?node_id=${encodeURIComponent(nodeID)}`
      writeUpstream(res, await upstream(config, identity, 'registry', `/v1/rollouts/stable/${encodeURIComponent(artifactName)}${query}`, req))
      return
    }
    if (req.method === 'PUT' && artifactName !== undefined) {
      try {
        writeUpstream(res, await upstream(config, identity, 'registry', `/v1/rollouts/stable/${encodeURIComponent(artifactName)}`, req, 'PUT', await readBody(req)))
      } catch (error) {
        writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' })
      }
      return
    }
    writeJson(res, artifactName === undefined ? 400 : 405, { error: artifactName === undefined ? 'invalid artifact id' : 'method not allowed' })
    return
  }
  if (req.method === 'POST' && pathname === '/lumo/api/registry/plan') {
    if (config.deploymentMode === 'local') {
      writeJson(res, 501, { error: '本地单机没有已连接的制品注册表，无法生成签名安装计划。' })
      return
    }
    try {
      writeUpstream(res, await upstream(config, identity, 'registry', '/v1/plan', req, 'POST', await readBody(req)))
    } catch (error) {
      writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' })
    }
    return
  }

  const placement = pathname.match(/^\/lumo\/api\/scheduler\/placements(?:\/([^/]+))?$/u)
  if (placement !== null) {
    const taskID = placement[1] === undefined ? undefined : safeID(placement[1])
    if (placement[1] !== undefined && taskID === undefined) { writeJson(res, 400, { error: 'invalid task id' }); return }
    if (req.method === 'GET' && taskID !== undefined) {
      writeUpstream(res, await upstream(config, identity, 'scheduler', `/v1/placements/${encodeURIComponent(taskID)}`, req)); return
    }
    if (req.method === 'POST' && taskID === undefined) {
      try { writeUpstream(res, await upstream(config, identity, 'scheduler', '/v1/placements', req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
      return
    }
  }

  if (req.method === 'POST' && pathname === '/lumo/api/scheduler/reconcile') {
    try { writeUpstream(res, await upstream(config, identity, 'scheduler', '/v1/reconcile', req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return
  }

  const request = { config, identity, req, res, pathname }
  if (await handleKnowledgeManagementRoutes(request, knowledge, objectStore, officeToPdf)) return
  if (await handleSkillCatalogRoutes(request, skills, skillhubRuntime, localAssets)) return

  if (req.method === 'GET' && pathname === '/lumo/api/workers') {
    const query = new URL(req.url ?? '/', 'http://lumo.local').search
    writeUpstream(res, await upstream(config, identity, 'governance', `/v1/workers${query}`, req))
    return
  }

  if (await threadReadRoute(req, res, pathname, { config, identity, agentThreads, upstream, writeJson, writeUpstream, requireClusterReady, readBody })) return

  if (req.method === 'GET' && pathname === '/lumo/api/collaboration/teams') {
    if (agentTeams === undefined) {
      // 缺席要说成缺席。回一个空列表读起来是「没有团队」——那是一个结论，
      // 而这个部署可能只是没装 agent-teams。
      writeJson(res, 503, { error: 'agent_teams_unavailable', detail: 'ctx.lumoAgentTeams 未装配' })
      return
    }
    try {
      const visible = (team: { realm?: string; ownerUserId?: string }) => team.realm === identity.realm
        && (isRealmAdmin(identity) || team.ownerUserId === identity.userId)
      const listed = (await agentTeams.list()).filter(visible)
      const teams = await Promise.all(listed.map(async entry => {
        const projected = await agentTeams.status(entry.id)
        if (!visible(projected.team)) return undefined
        return {
          id: projected.team.id,
          name: projected.team.name,
          topology: projected.team.topology,
          captain_session_id: projected.team.captainSessionId,
          // 成员原样带出，**包括 ownerUserId 缺省**：客户端靠 `undefined` 把它放进
          // 「未绑定」区，在这里补一个空串会让两种含义在传输中就已经分不开。
          members: projected.team.members,
          tasks: projected.team.tasks,
          progress: projected.progress,
          settled: projected.settled,
        }
      }))
      writeJson(res, 200, { teams: teams.filter(team => team !== undefined), capabilities: agentTeams.capabilitiesOrNull?.() ?? null })
    } catch (error) {
      writeJson(res, 502, { error: 'agent_teams_read_failed', detail: error instanceof Error ? error.message : '读取团队失败' })
    }
    return
  }

  if (pathname === '/lumo/api/environment/device/handoffs' && !ownerRequest(request)) {
    writeJson(res, 403, { error: 'local_owner_required' }); return
  }
  if (await handleSandboxRoutes(request)) return
  if (await handleOrganizationRoutes(request)) return
  if (await handleTaskRoutes(request, sessionLogQuery, objectStore)) return
  if (await handleProjectRoutes(request, projectBudgets)) return

  // 单机版 vault 知识源：构建状态与手动同步（仅 Local Desktop 装配该服务）。
  if (req.method === 'GET' && pathname === '/lumo/api/knowledge/vault/status') {
    if (vault === undefined) { writeJson(res, 501, { error: 'vault 知识源未装配（集群版不适用）' }); return }
    writeJson(res, 200, vault.status()); return
  }
  if (req.method === 'POST' && pathname === '/lumo/api/knowledge/vault/sync') {
    if (vault === undefined) { writeJson(res, 501, { error: 'vault 知识源未装配（集群版不适用）' }); return }
    try { writeJson(res, 200, await vault.sync()) } catch (error) { writeJson(res, knowledgeManagementStatus(error), { error: error instanceof Error ? error.message : 'vault sync failed' }) }
    return
  }

  if (req.method === 'GET' && pathname === '/lumo/api/connectors') {
    const query = new URL(req.url ?? '/', 'http://lumo.local').search
    writeUpstream(res, await upstream(config, identity, 'connector', `/connectors${query}`, req)); return
  }

  // 统一 Ask（P0-1）：旧 connector-approvals 路由保留兼容。
  if (await handleRunTreeRoute(req, res, pathname, runTreeStore, { readBody })) return
  if (await handleMemorySyncRoute(req, res, pathname, { readBody, reject: (s, e) => writeJson(res, s, { error: e }), forward: async (p, m, b) => writeUpstream(res, await upstream(config, identity, 'projects', p, req, m, b, 'application/json')) })) return
  if (await handleRemoteHostsRoute(req, res, pathname, remoteHosts, { readBody, userId: identity.userId })) return
  if (await handleDualRoute(req, res, pathname, { gateway: dualHost?.gateway, identity: { userId: identity.userId, realm: identity.realm, ...(identity.projectId === undefined ? {} : { projectId: identity.projectId }) }, readBody })) return
  if (await handleAcpRoute(req, res, pathname, { ...acpEngines, conversationAsks, sharedTools: sharedToolsFor(dualHost), identity: { userId: identity.userId, realm: identity.realm, ...(identity.projectId === undefined ? {} : { projectId: identity.projectId }) }, readBody })) return
  if (await handleDeviceRoutes(req, res, pathname, { connectorUrl: config.connectorUrl, headers: identityHeaders(config, identity), timeoutMs: config.timeoutMs, readBody, userId: identity.userId })) return
  if (await handleAsksRoute(req, res, pathname, { connectorUrl: config.connectorUrl, headers: identityHeaders(config, identity), timeoutMs: config.timeoutMs, readBody })) return
  if (req.method === 'GET' && pathname === '/lumo/api/connector-approvals') {
    writeUpstream(res, await upstream(config, identity, 'connector', '/approvals', req)); return
  }
  const connectorApprovalDecision = pathname.match(/^\/lumo\/api\/connector-approvals\/([^/]+)\/(approve|reject)$/u)
  if (req.method === 'POST' && connectorApprovalDecision !== null) {
    const approvalID = safeID(connectorApprovalDecision[1])
    if (approvalID === undefined) { writeJson(res, 400, { error: 'invalid approval id' }); return }
    writeUpstream(res, await upstream(config, identity, 'connector', `/approvals/${encodeURIComponent(approvalID)}/${connectorApprovalDecision[2]}`, req, 'POST')); return
  }

  const connectorManifest = pathname.match(/^\/lumo\/api\/connectors\/([^/]+)\/manifest$/u)
  const connectorOAuth = pathname.match(/^\/lumo\/api\/connectors\/([^/]+)\/oauth(\/refresh)?$/u)
  if (connectorOAuth !== null && ((connectorOAuth[2] === undefined && (req.method === 'GET' || req.method === 'DELETE')) || (connectorOAuth[2] !== undefined && req.method === 'POST'))) {
    if (!requireClusterReady(config, res)) return
    const connectorID = safeID(connectorOAuth[1])
    if (connectorID === undefined) { writeJson(res, 400, { error: 'invalid connector id' }); return }
    const path = `/connectors/${encodeURIComponent(connectorID)}/oauth${connectorOAuth[2] ?? ''}`
    writeUpstream(res, await upstream({ ...config, timeoutMs: Math.max(config.timeoutMs, 60_000) }, identity, 'connector', path, req, req.method)); return
  }
  if (pathname === '/lumo/api/connectors/capabilities' && req.method === 'GET') {
    if (!requireClusterReady(config, res)) return
    writeUpstream(res, await upstream(config, identity, 'connector', '/capabilities', req)); return
  }
  if (connectorManifest !== null && req.method === 'GET') {
    if (!requireClusterReady(config, res)) return
    const connectorID = safeID(connectorManifest[1])
    if (connectorID === undefined) { writeJson(res, 400, { error: 'invalid connector id' }); return }
    writeUpstream(res, await upstream(config, identity, 'connector', `/connectors/${encodeURIComponent(connectorID)}/manifest`, req)); return
  }

  const connector = pathname.match(/^\/lumo\/api\/connectors\/([^/]+)$/u)
  if (connector !== null && req.method === 'PUT') {
    if (!requireClusterReady(config, res)) return
    const connectorID = safeID(connector[1])
    if (connectorID === undefined) { writeJson(res, 400, { error: 'invalid connector id' }); return }
    try { writeUpstream(res, await upstream(config, identity, 'connector', `/connectors/${encodeURIComponent(connectorID)}`, req, 'PUT', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return
  }
  if (req.method === 'DELETE' && connector !== null) {
    const connectorID = safeID(connector[1])
    if (connectorID === undefined) { writeJson(res, 400, { error: 'invalid connector id' }); return }
    writeUpstream(res, await upstream(config, identity, 'connector', `/connectors/${encodeURIComponent(connectorID)}`, req, 'DELETE')); return
  }
  const connectorEnable = pathname.match(/^\/lumo\/api\/connectors\/([^/]+)\/enable$/u)
  if (req.method === 'POST' && connectorEnable !== null) {
    const connectorID = safeID(connectorEnable[1])
    if (connectorID === undefined) { writeJson(res, 400, { error: 'invalid connector id' }); return }
    writeUpstream(res, await upstream(config, identity, 'connector', `/connectors/${encodeURIComponent(connectorID)}/enable`, req, 'POST')); return
  }

  if (req.method === 'POST' && pathname === '/lumo/api/projects') {
    try { writeUpstream(res, await upstream(config, identity, 'projects', '/v1/projects', req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return
  }

  if (req.method === 'POST' && pathname === '/lumo/api/web/fetch') {
    try { writeUpstream(res, await upstream(config, identity, 'connector', '/web/fetch', req, 'POST', await readBody(req))) } catch (error) { writeJson(res, 413, { error: error instanceof Error ? error.message : 'invalid request body' }) }
    return
  }
  if (await handleSkillHubRoute(req, res, pathname, { config, identity, skillhubRuntime, isRealmAdmin, readJson, writeJson,
    resolveSkillDependencies: async (id, commands) => {
      if (!acpEngines) throw new Error('角色与专家目录尚未就绪，无法核验技能依赖')
      return acpEngines.rooms.skillDependencies(id, commands, identity)
    },
  })) return

  res.setHeader('allow', 'GET, POST, PUT, PATCH, DELETE')
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method ?? '')) { res.writeHead(405); res.end(); return }
  writeJson(res, 404, { error: 'unknown_lumo_endpoint' })
}

function ops(_req: IncomingMessage, res: ServerResponse): void { res.writeHead(302, { location: '/?lumo=operations' }); res.end() }

// P0-3 运行树：模块级单例，避免给 api() 增加参数；apply 时创建并开始监听 dsh 子 Agent 生命周期。
let runTreeStore: RunTreeStore | undefined
let remoteHosts: RemoteHostsService | undefined // P1 SSH 远端接入；LUMO_REMOTE_HOSTS=off 关闭
// P1 ACP 引擎会话：仅本地单机形态；LUMO_ACP_ENGINES=off 关闭。
let acpEngines: AcpEngines | undefined
let dualHost: DualHost | undefined
let conversationAsks: import('../../acp-engines/src/routes.ts').ConversationAsks | undefined
let connectedServers: ConnectedServers | undefined
let connectedProjects: ConnectedProjects | undefined
let connectedRunners: ConnectedRunners | undefined

export function apply(ctx: Context, config: Config): void {
  assertIdentityConfiguration(config)
  registerCreativeLifecycle(ctx, config.deploymentMode === 'local')
  if (config.deploymentMode === 'local') installDiffAnnotator(ctx, new DiskDiffCommentStore(join(dirname(resolve(config.skillhubInstallFile ?? '.lumo/skillhub-installs.json')), 'diff-comments')))
  let sourceOperations: SourceOperations | undefined
  ;({ runTreeStore, acpEngines, dualHost, conversationAsks, connectedServers, connectedProjects, connectedRunners, sourceOperations } = installWorkbenchRuntime(ctx, config))
  const sandboxChat = installSandboxTools(ctx, dualHost, config, acpEngines)
  registerHostFeatureRoutes(ctx, config.deploymentMode === 'local')
  installDeviceActions(ctx, config.deploymentMode === 'local', runTreeStore)
  remoteHosts = createRemoteHosts({ local: config.deploymentMode === 'local', stateDir: dirname(resolve(config.skillhubInstallFile ?? '.lumo/skillhub-installs.json')), runTree: runTreeStore, identity: { userId: config.userId, realm: config.realm } })
  if (remoteHosts) { const rh = remoteHosts; ctx.effect(() => () => rh.closeAll(), 'lumo-ui: close remote SSH tunnels') }
  let skillhubRuntime: SkillHubRuntime | undefined
  if (config.deploymentMode === 'local') {
    ctx.inject(['skills'], (skillsCtx) => {
      // Programmatic hosts and early desktop boot may invoke the dependency
      // callback before the concrete registry is attached. The API remains
      // usable; the runtime bridge will be installed once Cordis supplies it.
      if (skillsCtx.get('skills') === undefined) return
      const root = resolve(config.skillhubRoot ?? '.lumo/skills')
      const localAssets = new LocalAssetStore(join(dirname(resolve(config.skillhubInstallFile ?? '.lumo/skillhub-installs.json')), 'local-assets.json'), root)
      const runtime = registerSkillHubRuntime(skillsCtx, root, { authorizeLocalSkill: path => localAssets.runtimeSkillAuthorization(path) })
      skillsCtx.effect(() => {
        skillhubRuntime = runtime
        return () => { if (skillhubRuntime === runtime) skillhubRuntime = undefined }
      }, 'lumo-skillhub: installation runtime')
    })
  }
  // 预插件区间的深色引导。放在 registerRoutes 之外、inject 门之前：主题与
  // knowledge/skills 是否装配无关，任何形态下白底闪一帧都不可接受。
  ctx.on('webserver/index-inject', (table) => { table.push(lumoBootThemeInjection()) })
  if (config.desktopHandoffFile !== '') registerDesktopHandoff(ctx, config.desktopHandoffFile)
  const registerRoutes = (runtimeCtx: Context): void => {
    if (config.deploymentMode !== 'local' && runtimeCtx.get('knowledge') === undefined) throw new Error('lumo-platform-ui: ctx.knowledge is unavailable')
    runtimeCtx.effect(() => {
      // Local services can become available after the web server starts.
      const disposeApi = runtimeCtx.webServer.register({
        kind: 'prefix', path: '/lumo/api', handler: (req, res) => {
          if (!trustedWrite(req, new URL(req.url ?? '/', 'http://lumo.local').pathname, undefined, 'encrypted' in req.socket && req.socket.encrypted === true)) {
            writeJson(res, 403, { error: 'same_origin_write_required' })
            return
          }
          return api(
          config,
          runtimeCtx.get('knowledge') as KnowledgeQueryService | undefined,
          runtimeCtx.get('skills') as SkillRegistryService | undefined,
          runtimeCtx.get('sessionLogQuery') as SessionLogQuerySeam | undefined,
          runtimeCtx.get('knowledgeVault') as VaultService | undefined,
          req, res, skillhubRuntime,
          // 与 knowledgeVault 同样是**机会式**的取法，不进上面的 inject 列表：
          // inject 会等到列出的服务全部就绪才注册路由，把 lumoAgentTeams 加进去就等于
          // 「没装 agent-teams 的形态整个 /lumo/api 都不工作」——一个可选功能拖垮全部。
          // 取不到时路由回 503 并说明缺席，其余面照常。
          runtimeCtx.get('lumoAgentTeams') as AgentTeamsService | undefined,
          runtimeCtx.get('objectStore') as ObjectStoreService | undefined,
          runtimeCtx.get('officeToPdf') as OfficeToPdfService | undefined,
          runtimeCtx.get('agentThreads') as AgentThreadReader | undefined,
          runtimeCtx.get('projectBudgets') as ProjectBudgetService | undefined,
          runtimeCtx.get('knowledgeAuthenticatedQuery') as AuthenticatedKnowledgeQuery | undefined,
          runtimeCtx.get('agentTeamsQuality') as TeamQualityService | undefined,
          runtimeCtx.get('diffAnnotator') as DiffAnnotator | undefined,
          runtimeCtx.get('worktreeLease') as WorktreeLeaseSeam | undefined,
          runtimeCtx.get('automationManagement') as AutomationManagementService | undefined,
          runtimeCtx.get('creativeLifecycle') as CreativeLifecycle | undefined,
          runtimeCtx.get('credentials') as TaskSourceCredentials | undefined, sourceOperations, sandboxChat,
        ).catch((error: unknown) => {
          runtimeCtx.logger?.error?.('lumo-api unhandled error: %s', error)
          if (!res.headersSent) writeJson(res, 500, { error: 'internal_error' })
          else if (!res.writableEnded) res.end()
        })
        },
      })
      const disposeOps = runtimeCtx.webServer.register({ kind: 'exact', path: '/lumo/ops', handler: ops })
      return () => { disposeApi(); disposeOps() }
    }, 'lumo-platform-ui: same-origin API')
  }
  if (config.deploymentMode === 'local') registerRoutes(ctx)
  else ctx.inject(['knowledge', 'skills', 'sessionLogQuery'], registerRoutes)
}

export default apply
