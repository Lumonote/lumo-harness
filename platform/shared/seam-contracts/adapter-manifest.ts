/** Runtime adapter facts. Capabilities are explicit declarations, never inferred from a CLI name. */
export const ADAPTER_CAPABILITIES = ['codeEdit', 'webSearch', 'computerUse', 'mcp', 'loadSession', 'image', 'embeddedContext'] as const
export type AdapterCapability = typeof ADAPTER_CAPABILITIES[number]
export interface AdapterManifest {
  id: string
  version: string
  protocol: 'acp' | 'codex-app-server'
  acpVersions: number[]
  capabilities: Partial<Record<AdapterCapability, boolean>>
  rateLimits?: { requestsPerMinute?: number; concurrentSessions?: number }
}
export interface AdapterRegistration { realm: string; node_id: string; manifest: AdapterManifest }

export function validateAdapterManifest(value: unknown): AdapterManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('adapter manifest must be an object')
  const m = value as AdapterManifest
  if (typeof m.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(m.id) || typeof m.version !== 'string' || !m.version.trim() || m.version.length > 128 || !['acp', 'codex-app-server'].includes(m.protocol)) throw new TypeError('invalid adapter identity')
  if (!Array.isArray(m.acpVersions) || !m.acpVersions.length || m.acpVersions.length > 16 || m.acpVersions.some(v => !Number.isSafeInteger(v) || v < 1)) throw new TypeError('invalid ACP versions')
  if (!m.capabilities || typeof m.capabilities !== 'object' || Array.isArray(m.capabilities) || Object.entries(m.capabilities).some(([k, v]) => !ADAPTER_CAPABILITIES.includes(k as AdapterCapability) || typeof v !== 'boolean')) throw new TypeError('invalid adapter capabilities')
  if (m.rateLimits !== undefined && (!m.rateLimits || typeof m.rateLimits !== 'object' || Array.isArray(m.rateLimits) || Object.entries(m.rateLimits).some(([k, v]) => !['requestsPerMinute', 'concurrentSessions'].includes(k) || !Number.isSafeInteger(v) || v < 1 || v > 1_000_000))) throw new TypeError('invalid adapter rate limits')
  return structuredClone(m)
}

export function adapterCapabilityKeys(manifest: AdapterManifest): string[] {
  return [`adapter.${manifest.id}`, ...ADAPTER_CAPABILITIES.filter(key => manifest.capabilities[key] === true).map(key => `adapter.${manifest.id}.${key}`)]
}
