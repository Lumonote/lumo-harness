import { object, TaskSourceError, type Row, type TaskSourcePermissions } from './task-source-core.ts'
import { providers, type Provider, type Values } from './task-source-providers.ts'

const validName = /^[A-Za-z0-9_.:-]{1,128}$/u
const names = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 64 &&
  value.every(name => typeof name === 'string' && validName.test(name)) && new Set(value).size === value.length

function supported(provider: Provider, env: NodeJS.ProcessEnv, reads: string[], actions: string[]) {
  const capabilities = provider.create(env, () => undefined).capabilities
  const available = provider.actions?.(env, () => undefined) ?? []
  return reads.every(id => capabilities.some(c => c.id === id)) && actions.every(id => available.some(a => a.id === id))
}

export function profilePermissions(provider: Provider, values: Values, raw: unknown): TaskSourcePermissions {
  const data = object(raw)
  const reads = data['reads'], actions = data['actions'], roles = data['roles']
  if (Object.keys(data).some(key => !['reads', 'actions', 'roles'].includes(key)) || !names(reads) || !names(actions) || !names(roles)) {
    throw new TaskSourceError('请检查读取权限、执行权限和角色列表。')
  }
  if (!supported(provider, provider.environment(values), reads, actions)) {
    throw new TaskSourceError('此来源不支持所选权限。')
  }
  return { reads, actions, roles }
}

interface Rule {
  reads?: string[]
  actions?: string[]
  roles?: string[]
  actionRoles?: Record<string, string[]>
  enableBuiltin?: boolean
  instances?: string[]
}

// LUMO_TASK_SOURCE_POLICY is set by the host. No profile field can modify it.
// With a policy present, only explicitly listed operations may run.
export function hostPolicy(raw?: string): Map<string, Rule> | undefined {
  if (raw === undefined) return
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw new TaskSourceError('LUMO_TASK_SOURCE_POLICY 需要有效的 JSON。') }
  const result = new Map<string, Rule>()
  const invalid = new TaskSourceError('LUMO_TASK_SOURCE_POLICY 权限配置无效，已拒绝访问。')
  if (parsed !== object(parsed)) throw invalid
  for (const [provider, value] of Object.entries(object(parsed))) {
    const rule = object(value)
    const definition = providers.find(item => item.id === provider)
    if (!definition || value !== rule) throw invalid
    for (const [key, item] of Object.entries(rule)) {
      if (['reads', 'actions', 'roles', 'instances'].includes(key) && names(item)) continue
      if (key === 'enableBuiltin' && typeof item === 'boolean') continue
      if (key === 'actionRoles' && item === object(item) && Object.entries(item as Row).every(([id, list]) => validName.test(id) && names(list))) continue
      throw invalid
    }
    // Reject misspelled role restrictions instead of silently allowing the
    // intended operation without its required role.
    const checked: Rule = rule
    const actionIds = [...(checked.actions ?? []), ...Object.keys(checked.actionRoles ?? {})]
    if (!supported(definition, {}, checked.reads ?? [], actionIds)) throw invalid
    result.set(provider, checked)
  }
  return result
}

export function accessFor(policy: Map<string, Rule> | undefined, provider: string, instance: string,
  assigned: TaskSourcePermissions | undefined, roles: readonly string[]) {
  const rule = policy?.get(provider)
  const builtin = instance === provider
  const inScope = !rule?.instances || rule.instances.includes(instance)
  const matches = (allowed: string[]) => allowed.some(role => roles.includes(role))
  return {
    read(id: string) {
      return inScope && (!rule?.reads || rule.reads.includes(id)) && (!assigned || assigned.reads.includes(id))
    },
    action(id: string) {
      if (!inScope || (policy && !rule?.actions?.includes(id))) return false
      if (builtin ? !rule?.enableBuiltin : !assigned?.actions.includes(id)) return false
      if (assigned?.roles.length && !matches(assigned.roles)) return false
      if (rule?.roles && !matches(rule.roles)) return false
      const required = rule?.actionRoles?.[id]
      return !required || matches(required)
    },
  }
}
