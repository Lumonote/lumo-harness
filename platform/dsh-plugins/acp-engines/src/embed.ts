import { AdapterReporter, refreshCliAgents } from './adapter-discovery.ts'
import type { AgentSkills } from './prompt-context.ts'
/**
 * 嵌入入口：不依赖 Cordis / webServer 类型，供 lumo-ui 直接相对导入（lumo-ui 不需要把本包加进依赖）。
 * 开关语义见 index.ts 顶部注释。
 */
import { EngineHost, type EngineHostOptions } from './engine-host.ts'
import { SessionAskBroker } from './permission-asks.ts'
import { BUILTIN_ENGINES, EngineRegistry } from './registry.ts'
import type { RunTreeSink } from './run-tree-link.ts'
import { dirname, join } from 'node:path'
import { RoleRooms } from './role-rooms.ts'
import { AttachmentStore } from './attachment-store.ts'
import { RoleRoomStore } from './role-room-store.ts'
import { ManagedCliTools } from './managed-cli.ts'
import { createTraeLogin } from './trae-login.ts'

export { handleAcpRoute, ACP_PREFIX, type AcpRouteDeps } from './routes.ts'

export interface AcpEngines { host: EngineHost; asks: SessionAskBroker; rooms: RoleRooms; attachments: AttachmentStore; cli: ManagedCliTools; skills?: AgentSkills | undefined }

export function acpEnginesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.LUMO_ACP_ENGINES ?? '').trim().toLowerCase()
  return !(v === 'off' || v === '0' || v === 'false' || v === 'legacy')
}

/** 关闭时返回 undefined；路由据此回 501。 */
export function createAcpEngines(options: { skills?: AgentSkills; recoveryIndexPath?: string; runTree?: RunTreeSink; env?: NodeJS.ProcessEnv; mcpServers?: EngineHostOptions['mcpServers']; onSessionClosed?: EngineHostOptions['onSessionClosed']; onSessionActivity?: EngineHostOptions['onSessionActivity'] } = {}): AcpEngines | undefined {
  const env = options.env ?? process.env
  if (!acpEnginesEnabled(env)) return undefined
  const disabled = new Set((env.LUMO_ACP_DISABLED_ENGINES ?? '').split(',').map(s => s.trim()).filter(Boolean))
  const max = Number(env.LUMO_ACP_MAX_SESSIONS ?? 8)
  const asks = new SessionAskBroker()
  const cli = new ManagedCliTools(env.LUMO_CLI_HOME ?? join(options.recoveryIndexPath ? dirname(options.recoveryIndexPath) : '.lumo', 'cli-tools'))
  const traeLogin = createTraeLogin(env)
  const engines = BUILTIN_ENGINES.map(engine => engine.id === 'trae' && traeLogin
    ? { ...engine, authHint: '优先沿用 CLI 登录。未登录时自动尝试最近使用的 TRAE 国内版或国际版账号。' }
    : engine)
  const registry = new EngineRegistry(engines, disabled, { managed: id => cli.resolve(id) })
  const reporter = env.LUMO_ADAPTER_REGISTRY_URL ? new AdapterReporter({ url: env.LUMO_ADAPTER_REGISTRY_URL, token: env.LUMO_CONTROL_PLANE_TOKEN ?? '', realm: env.LUMO_REALM ?? '', nodeId: env.LUMO_NODE_ID ?? '', onError: error => console.warn('adapter refresh failed:', String(error)) }) : undefined
  const host = new EngineHost({ ...(reporter ? { onAdapterHandshake: manifest => reporter.publish(manifest), onClose: () => reporter.close(), onAdapterInventory: ids => reporter.retain(ids), onAdapterUnavailable: id => reporter.forget(id) } : {}),
    traeLogin,
    ...(env.LUMO_CLI_AGENT_GATEWAY_URL ? { refreshAdapters: () => refreshCliAgents(registry, { url: env.LUMO_CLI_AGENT_GATEWAY_URL!, token: env.LUMO_CONTROL_PLANE_TOKEN ?? '', realm: env.LUMO_REALM ?? '' }) } : {}), ...(options.recoveryIndexPath ? { recoveryIndexPath: options.recoveryIndexPath } : {}), registry, asks, ...(options.runTree ? { runTree: options.runTree } : {}), ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}), ...(options.onSessionClosed ? { onSessionClosed: options.onSessionClosed } : {}), ...(options.onSessionActivity ? { onSessionActivity: options.onSessionActivity } : {}), maxSessions: Number.isSafeInteger(max) && max > 0 ? max : 8 })
  const attachments = new AttachmentStore(options.recoveryIndexPath ? join(dirname(options.recoveryIndexPath), 'acp-attachments') : undefined)
  const rooms = new RoleRooms(host, new RoleRoomStore(options.recoveryIndexPath ? join(dirname(options.recoveryIndexPath), 'acp-role-rooms.json') : undefined), attachments, options.skills)
  return { host, asks, rooms, attachments, cli, skills: options.skills }
}
