import { validateAdapterManifest, type AdapterManifest, type AdapterRegistration } from '../../../shared/seam-contracts/adapter-manifest.ts'
import type { InitializeResponse } from './acp-protocol.ts'
import type { EngineDefinition, EngineRegistry } from './registry.ts'

export function handshakeManifest(engine: EngineDefinition, init: InitializeResponse): AdapterManifest {
  const declared = engine.manifest?.capabilities ?? {}
  const capabilities = init.agentCapabilities
  return validateAdapterManifest({
    id: engine.id, version: init.agentInfo?.version ?? engine.manifest?.version ?? 'unknown', protocol: engine.protocol,
    acpVersions: [init.protocolVersion], capabilities: { ...declared, loadSession: capabilities?.loadSession === true,
      image: capabilities?.promptCapabilities?.image === true, embeddedContext: capabilities?.promptCapabilities?.embeddedContext === true,
      mcp: declared.mcp === true || capabilities?.mcpCapabilities?.http === true || capabilities?.mcpCapabilities?.sse === true },
    ...(engine.manifest?.rateLimits ? { rateLimits: engine.manifest.rateLimits } : {}),
  })
}

/** A scoped node reporter. Failed refreshes leave the old report to expire at the Registry. */
export class AdapterReporter {
  private readonly manifests = new Map<string, AdapterManifest>()
  private closed = false
  private inventoryGeneration = 0
  private timer: ReturnType<typeof setInterval> | undefined
  constructor(private readonly config: { url: string; token: string; realm: string; nodeId: string; fetch?: typeof fetch; onError?: (error: unknown) => void }) {
    if (!config.token || !config.realm || !config.nodeId) throw new Error('adapter registry requires a token, realm and node identity')
  }
  async publish(manifest: AdapterManifest): Promise<void> {
    if (this.closed) return
    const generation = this.inventoryGeneration
    const registration: AdapterRegistration = { realm: this.config.realm, node_id: this.config.nodeId, manifest }
    const response = await (this.config.fetch ?? fetch)(`${this.config.url.replace(/\/$/u, '')}/v1/adapters`, {
      method: 'POST', headers: { authorization: `Bearer ${this.config.token}`, 'content-type': 'application/json', 'X-Lumo-Realm': this.config.realm },
      body: JSON.stringify(registration), signal: AbortSignal.timeout(5000), redirect: 'error',
    })
    if (!response.ok) throw new Error(`adapter registry returned ${response.status}`)
    await response.body?.cancel()
    if (this.closed || generation !== this.inventoryGeneration) return
    this.manifests.set(manifest.id, manifest)
    if (!this.timer) { this.timer = setInterval(() => { for (const m of this.manifests.values()) void this.publish(m).catch(error => this.config.onError?.(error)) }, 60_000); this.timer.unref() }
  }
  retain(ids: ReadonlySet<string>): void { this.inventoryGeneration++; for (const id of this.manifests.keys()) if (!ids.has(id)) this.manifests.delete(id) }
  forget(id: string): void { this.inventoryGeneration++; this.manifests.delete(id) }
  close(): void { this.closed = true; if (this.timer) clearInterval(this.timer); this.timer = undefined; this.manifests.clear() }
}

/** Only an administrator-owned gateway catalog supplies executable definitions; requests never supply commands. */
export async function refreshCliAgents(registry: EngineRegistry, config: { url: string; token: string; realm: string; fetch?: typeof fetch }): Promise<void> {
  if (!config.token || !config.realm) throw new Error('CLI agent discovery requires a token and realm')
  const response = await (config.fetch ?? fetch)(`${config.url.replace(/\/$/u, '')}/cli-agents`, { headers: { authorization: `Bearer ${config.token}`, 'X-Lumo-Realm': config.realm, 'X-Lumo-User': 'adapter-discovery', 'X-Lumo-Roles': 'admin' }, signal: AbortSignal.timeout(5000), redirect: 'error' })
  if (!response.ok) throw new Error(`CLI agent discovery returned ${response.status}`)
  const raw = await response.text()
  if (raw.length > 1_048_576) throw new Error('CLI agent catalog too large')
  const body = JSON.parse(raw) as { items: Array<{ manifest: AdapterManifest; command: string; args: string[]; label: string }> }
  if (!Array.isArray(body.items) || body.items.length > 128) throw new Error('invalid CLI agent catalog')
  const definitions = body.items.map(item => {
    const manifest = validateAdapterManifest(item.manifest)
    if (manifest.protocol !== 'acp' || typeof item.command !== 'string' || !item.command || item.command.length > 4096 || /[\r\n\0]/u.test(item.command) || !Array.isArray(item.args) || item.args.length > 128 || item.args.some(arg => typeof arg !== 'string' || arg.length > 8192 || arg.includes('\0'))) throw new Error('invalid CLI agent command')
    return { id: manifest.id, label: item.label || manifest.id, protocol: 'acp' as const, provider: manifest.id, commands: [{ bin: item.command, args: item.args }], manifest }
  })
  registry.replaceDiscovered(definitions)
}
