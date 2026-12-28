import { createHash } from 'node:crypto'
import { findExecutable } from '../../acp-engines/src/registry.ts'
import type { SourceAction } from './task-action-core.ts'
import { readLimit, readTimeout, serverBase, TaskSourceError, type TaskSource, type TaskSourceData } from './task-source-core.ts'
import { accessFor, hostPolicy } from './task-source-policy.ts'
import { providers, profileFields, type Lookup, type Provider } from './task-source-providers.ts'
import type { SourceProfile } from './task-source-profiles.ts'

export { TaskSourceError } from './task-source-core.ts'
export type { TaskSourceId, TaskSource, TaskSourceData, TaskSourceProject, TaskSourceTask, TaskSourceField, TaskSourceCapability,
  TaskSourceAction, TaskSourcePermissions } from './task-source-core.ts'

// CLI profiles may select an existing context, never an executable, config path
// or inherited API credential. Host-managed CLI locations remain authoritative.
function cliEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  for (const key of ['HOME', 'USERPROFILE', 'SystemRoot', 'PATH', 'KUBECONFIG', 'DOCKER_CONFIG', 'DOCKER_HOST', 'DOCKER_CERT_PATH', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY']) {
    if (env[key]) result[key] = env[key]
  }
  return result
}

interface Instance {
  timeoutMs: number
  read(capability: string | undefined, signal: AbortSignal): Promise<TaskSourceData>
  resolve(action: string): { action: SourceAction; target: string; revision: string } | undefined
}

export function taskSources(env = process.env, lookup: Lookup = findExecutable, profiles: SourceProfile[] = [], editable = false, roles: readonly string[] = []) {
  const sources: TaskSource[] = []
  const instances = new Map<string, Instance>()
  const policy = hostPolicy(env.LUMO_TASK_SOURCE_POLICY)
  const bins = new Map<string, string | undefined>()
  const find: Lookup = name => {
    if (!bins.has(name)) bins.set(name, lookup(name))
    return bins.get(name)
  }

  function register(provider: Provider, profile?: SourceProfile) {
    const config: NodeJS.ProcessEnv = profile ? {
      ...cliEnvironment(env), ...provider.environment(profile.values), LUMO_TASK_SOURCE_LIMIT: profile.values.limit,
      LUMO_TASK_SOURCE_TIMEOUT: profile.values.timeout,
    } : env
    const adapter = provider.create(config, find)
    const id = profile?.id ?? provider.id
    const access = accessFor(policy, provider.id, id, profile?.permissions, roles)
    const capabilities = adapter.capabilities.map(({ read, ...metadata }) => access.read(metadata.id)
      ? { ...metadata, configured: Boolean(read) }
      : { ...metadata, configured: false, setup: '当前实例未授权读取此内容。' })
    const first = capabilities.find(item => item.configured)
    const actions = provider.actions?.(config, find) ?? []
    const source: TaskSource = {
      id, provider: provider.id, label: profile?.label ?? adapter.label, description: adapter.description,
      setup: adapter.setup, configured: Boolean(first), capabilities,
      actions: actions.map(({ id, label, fields, run, setup }) => {
        const allowed = access.action(id)
        return { id, label, fields: allowed ? fields : [], configured: Boolean(run), allowed, ...(setup && { setup }) }
      }),
    }
    if (editable) source.fields = profileFields(provider)
    if (profile) {
      const values: Record<string, string> = {}
      let hasSecret = false
      for (const { key, secret } of profileFields(provider)) {
        const value = profile.values[key]
        if (value && secret) hasSecret = true
        else if (value) values[key] = value
      }
      source.profile = { values, hasSecret, ...(profile.permissions && { permissions: profile.permissions }) }
    }
    sources.push(source)
    const limit = readLimit(config)
    instances.set(id, {
      timeoutMs: readTimeout(config) * 1000,
      async read(capability, signal) {
        const action = adapter.capabilities.find(item => item.id === (capability ?? first?.id))
        if (!action?.read || !access.read(action.id)) throw new TaskSourceError(action?.setup ?? source.setup)
        const result = await action.read(signal)
        const tasks = result.tasks.slice(0, limit)
        const used = new Set(tasks.map(t => t.projectId))
        return { tasks, projects: result.projects.filter((group, i) => i < limit || used.has(group.id)) }
      },
      resolve(actionId) {
        const action = actions.find(item => item.id === actionId)
        if (!action?.run || !access.action(action.id)) return
        const prefix = provider.id.toUpperCase() + '_'
        const site = serverBase(config[prefix + 'BASE_URL']) ?? (provider.id === 'gitlab' ? 'https://gitlab.com' : '')
        const target = [adapter.label, profile?.label, site, config[prefix + 'API_PATH'], action.target].filter(Boolean).join(' · ')
        // Bind the confirmation to the exact host configuration (including
        // credentials) without retaining credentials or closures in pending tickets.
        const settings = Object.keys(config).filter(key => key.startsWith(prefix) || key.startsWith('LUMO_TASK_SOURCE_')).sort()
        const revision = createHash('sha256').update(JSON.stringify([
          id, target, action.id, action.fields, settings.map(key => [key, config[key]]),
          cliEnvironment(config), profile?.permissions, env.LUMO_TASK_SOURCE_POLICY,
          provider.id === 'k8s' ? bins.get('kubectl') : provider.id === 'docker' ? bins.get('docker') : undefined,
        ])).digest('hex')
        return { action, target, revision }
      },
    })
  }

  for (const provider of providers) register(provider)
  for (const profile of profiles) {
    const provider = providers.find(item => item.id === profile.provider)
    if (provider) register(provider, profile)
  }
  async function read(id: string, signal: AbortSignal, capability?: string) {
    const instance = instances.get(id)
    if (!instance) throw new TaskSourceError('未知来源。')
    return instance.read(capability, signal)
  }
  return {
    sources, read, timeoutMs: (id: string) => instances.get(id)?.timeoutMs ?? 15_000,
    resolve: (id: string, action: string) => instances.get(id)?.resolve(action),
  }
}
