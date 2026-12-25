import { describe, it, expect, vi } from 'vitest'
import { AdapterReporter, handshakeManifest, refreshCliAgents } from '../src/adapter-discovery.ts'
import { EngineRegistry } from '../src/registry.ts'
import { adapterCapabilityKeys, validateAdapterManifest } from '../../../shared/seam-contracts/adapter-manifest.ts'

const manifest = { id: 'custom', version: '1', protocol: 'acp' as const, acpVersions: [1], capabilities: { codeEdit: true, webSearch: true } }
const definition = { id: 'custom', label: 'Custom', protocol: 'acp' as const, provider: 'custom', commands: [{ bin: 'custom-agent', args: ['acp'] }], manifest }
describe('adapter runtime contracts', () => {
  it('keeps capabilities scoped to one adapter and only accepts explicit declarations', () => {
    const result = handshakeManifest(definition, { protocolVersion: 1, agentInfo: { version: '2.1' }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } })
    expect(result.version).toBe('2.1')
    expect(adapterCapabilityKeys(result)).toEqual(expect.arrayContaining(['adapter.custom.webSearch', 'adapter.custom.loadSession', 'adapter.custom.mcp']))
    expect(result.capabilities.computerUse).toBeUndefined()
    expect(() => validateAdapterManifest({ ...manifest, capabilities: { arbitrary: true } })).toThrow()
    expect(() => validateAdapterManifest({ ...manifest, rateLimits: { requestsPerMinute: 0 } })).toThrow()
  })
  it('refreshes registered facts with scoped identity and stops on dispose', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn(async () => new Response('{}'))
    const reporter = new AdapterReporter({ url: 'http://registry', token: 'node-secret', realm: 'team', nodeId: 'node-a', fetch: fetcher as typeof fetch })
    try {
      await reporter.publish(manifest)
      expect(JSON.parse(fetcher.mock.calls[0]![1]?.body as string)).toEqual({ realm: 'team', node_id: 'node-a', manifest })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(fetcher).toHaveBeenCalledTimes(2)
      reporter.forget(manifest.id)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(fetcher).toHaveBeenCalledTimes(2)
      reporter.close()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(fetcher).toHaveBeenCalledTimes(2)
    } finally { reporter.close(); vi.useRealTimers() }
  })
  it('hot loads and removes only gateway-owned adapters without changing built-ins', async () => {
    const registry = new EngineRegistry([{ ...definition, id: 'built-in' }])
    const item = { label: 'Custom', command: 'custom-agent', args: ['acp'], manifest }
    let items = [item]
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ items })))
    const config = { url: 'http://gateway', realm: 'team', token: 'service', fetch: fetcher as typeof fetch }
    await refreshCliAgents(registry, config)
    expect(registry.get('custom')?.commands[0]?.bin).toBe('custom-agent')
    items = [{ ...item, manifest: { ...manifest, id: 'built-in' } }]
    await expect(refreshCliAgents(registry, config)).rejects.toThrow('cannot replace')
    expect(registry.get('custom')).toBeDefined()
    items = []
    await refreshCliAgents(registry, config)
    expect(registry.get('custom')).toBeUndefined()
    expect(registry.get('built-in')).toBeDefined()
  })
  it('does not silently substitute a catalog on access or protocol failure', async () => {
    const registry = new EngineRegistry([])
    await expect(refreshCliAgents(registry, { url: 'http://gateway', token: 'x', realm: 'team', fetch: vi.fn(async () => new Response('', { status: 403 })) })).rejects.toThrow('403')
  })
})
