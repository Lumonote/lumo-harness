import { createHash, randomUUID } from 'node:crypto'
import { credentialKey, type CredentialProvider, type CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { object, TaskSourceError, type Row, type TaskSourcePermissions } from './task-source-core.ts'
import { profilePermissions } from './task-source-policy.ts'
import { profileValues, providers, type Values } from './task-source-providers.ts'

export type TaskSourceCredentials = Pick<CredentialProvider, 'readRecord' | 'modifyRecord'>
export interface SourceProfile { id: string; label: string; provider: string; values: Values; permissions?: TaskSourcePermissions }
const maxProfiles = 32
const instanceId = /^instance-[a-f0-9-]{36}$/u

function parseProfile(input: Row, id: string, old?: SourceProfile): SourceProfile {
  const provider = providers.find(item => item.id === input['provider'])
  if (!provider || old && old.provider !== provider.id) throw new TaskSourceError('来源类型无效。')
  const label = input['label'], values = input['values']
  if (typeof label !== 'string' || !label.trim() || label.length > 64 || /[\x00-\x1f\x7f]/u.test(label)) {
    throw new TaskSourceError('实例名称应为 1 到 64 个字符。')
  }
  if (Object.keys(input).some(key => !['id', 'provider', 'label', 'values', 'permissions'].includes(key)) || !values || typeof values !== 'object' || Array.isArray(values)) {
    throw new TaskSourceError('配置格式无效。')
  }
  const profile: SourceProfile = { id, label: label.trim(), provider: provider.id, values: profileValues(provider, object(values), old?.values) }
  if (input['permissions'] !== undefined) profile.permissions = profilePermissions(provider, profile.values, input['permissions'])
  else if (old?.permissions) throw new TaskSourceError('请重新加载实例并核对操作权限。')
  return profile
}

// Validate before using an on-disk record as an endpoint or exposing its public fields.
// Refuse to overwrite a corrupt or newer schema.
function decode(record?: CredentialRecord): SourceProfile[] {
  if (!record) return []
  const data = record.kind === 'grant' ? object(record.payload) : {}
  const entries = data['profiles']
  const invalid = new Error('Invalid source profile store')
  if (data['version'] !== 1 || !Array.isArray(entries) || entries.length > maxProfiles) throw invalid
  const ids = new Set<string>()
  return entries.map(value => {
    const row = object(value), id = row['id']
    if (typeof id !== 'string' || !instanceId.test(id) || ids.has(id)) throw invalid
    ids.add(id)
    try { return parseProfile(row, id) } catch { throw invalid }
  })
}

export function sourceProfiles(credentials: TaskSourceCredentials, owner: { realm: string; userId: string }) {
  const scope = createHash('sha256').update(JSON.stringify([owner.realm, owner.userId])).digest('hex')
  const key = credentialKey('lumo-platform-ui', 'task-sources-' + scope)
  return {
    async list() { return decode(await credentials.readRecord(key)) },
    async save(input: Row, reserved: string[]) {
      let id = ''
      await credentials.modifyRecord(key, async current => {
        const profiles = decode(current)
        const prior = profiles.find(p => p.id === input['id'])
        if (input['id'] !== undefined && !prior) throw new TaskSourceError('实例已移除，请重新检测。')
        if (!prior && profiles.length >= maxProfiles) throw new TaskSourceError('本机最多保存 32 个实例。')
        const next = parseProfile(input, prior?.id ?? 'instance-' + randomUUID(), prior)
        const names = [...reserved, ...profiles.filter(p => p !== prior).map(p => p.label)]
        if (names.some(name => name.toLowerCase() === next.label.toLowerCase())) throw new TaskSourceError('该名称已使用，请换一个实例名称。')
        id = next.id
        if (prior) profiles[profiles.indexOf(prior)] = next
        else profiles.push(next)
        return { kind: 'grant', payload: { version: 1, profiles } }
      })
      return id
    },
    async remove(id: string) {
      await credentials.modifyRecord(key, async current => {
        const profiles = decode(current)
        if (!profiles.some(p => p.id === id)) throw new TaskSourceError('未找到自定义实例。')
        return { kind: 'grant', payload: { version: 1, profiles: profiles.filter(p => p.id !== id) } }
      })
    },
  }
}
