import { dirname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { createAcpEngines, type AcpEngines } from '../../acp-engines/src/embed.ts'
import type { Config } from './index.ts'
import { RunTreeStore, registerRunTreeCollector } from './run-tree-api.ts'
import { registerServerHealth } from './server-health.ts'
import { acpSkills } from './acp-skills.ts'
import { installDualPlugins, acpMcpOptions } from './dual-plugins-api.ts'
import { installSharedTools } from './shared-tools.ts'
import { createSourceAudit } from './task-source-audit.ts'
import { SourceOperations } from './task-source-operations.ts'
import { installSourceTools } from './task-source-tools.ts'
import { computerSessionActivity, installSharedComputerTools } from './shared-computer-tools.ts'
import { ConnectedServers } from './connected-servers.ts'
import { ConnectedProjects } from './connected-projects.ts'
import { ConnectedRunners } from './connected-runners.ts'
import { installConnectedMemoryTools } from './connected-memory-tools.ts'
export type { ConnectedServers, ConnectedProjects, ConnectedRunners }

/** Keep engine, shared approval and connected project lifecycles in one host
 * composition. Non-local hosts never restore local connection consents. */
export function installWorkbenchRuntime(ctx: Context, config: Config) {
  const stateDir = dirname(resolve(config.skillhubInstallFile ?? '.lumo/skillhub-installs.json'))
  registerServerHealth(ctx, config)
  const runTree = new RunTreeStore(join(stateDir, 'run-tree.jsonl'))
  registerRunTreeCollector(ctx, runTree)
  let acpEngines: AcpEngines | undefined
  const dualHost = installDualPlugins(ctx, config, runTree, () => acpEngines?.host)
  const sourceOperations = config.deploymentMode === 'local' ? new SourceOperations(createSourceAudit(stateDir)) : undefined
  if (sourceOperations) {
    ctx.effect(() => () => sourceOperations.close(), 'lumo-ui: task source operations')
    installSourceTools(ctx, dualHost, sourceOperations, config)
  }
  const conversationAsks = installSharedTools(ctx, dualHost, config)
  acpEngines = config.deploymentMode === 'local' ? createAcpEngines({
    skills: acpSkills(() => ctx.get('skills') as import('@deepseek-ai/dsh-skill').SkillRegistry | undefined),
    recoveryIndexPath: join(stateDir, 'acp-sessions.json'), runTree, ...acpMcpOptions(dualHost),
    onSessionActivity: (session, activity) => {
      if (activity !== 'turn.started') dualHost?.mcp?.cancelCalls(session.id)
      computerSessionActivity(ctx, session, activity)
    },
  }) : undefined
  installSharedComputerTools(ctx, dualHost, config, () => acpEngines)
  if (acpEngines) {
    const engines = acpEngines
    ctx.effect(() => () => { engines.cli.dispose(); engines.rooms.dispose(); engines.host.closeAll() }, 'lumo-ui: reap ACP engine processes')
  }
  const connectedServers = config.deploymentMode === 'local' ? new ConnectedServers(join(stateDir, 'connected-servers.json')) : undefined
  const connectedProjects = connectedServers ? new ConnectedProjects(join(stateDir, 'connected-projects.json'), connectedServers) : undefined
  let connectedRunners: ConnectedRunners | undefined
  if (acpEngines && connectedServers && connectedProjects) {
    installConnectedMemoryTools(ctx, dualHost, { servers: connectedServers, projects: connectedProjects, engines: acpEngines, identity: { realm: config.realm, userId: config.userId, roles: config.roles } })
    const runners = new ConnectedRunners({ stateDir, servers: connectedServers, projects: connectedProjects, engines: acpEngines, conversationAsks })
    connectedRunners = runners
    void runners.restore().catch(() => ctx.logger.warn('本机协作运行器恢复未完成，请检查连接状态'))
    ctx.effect(() => () => runners.close(), 'lumo-ui: connected task runners')
  }
  return { runTreeStore: runTree, acpEngines, dualHost, conversationAsks, connectedServers, connectedProjects, connectedRunners, sourceOperations }
}
