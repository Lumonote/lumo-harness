import { describe, expect, it } from 'vitest'
import { adapterCapabilityKeys, validateAdapterManifest } from '../adapter-manifest.ts'

const manifest = { id: 'test-adapter', version: '1.0', protocol: 'acp', acpVersions: [1], capabilities: { codeEdit: true, computerUse: false }, rateLimits: { concurrentSessions: 2 } }

describe('adapter manifest contract', () => {
  it('preserves explicit capabilities in an immutable copy and namespaces placement facts', () => {
    const parsed = validateAdapterManifest(manifest)
    expect(adapterCapabilityKeys(parsed)).toEqual(['adapter.test-adapter', 'adapter.test-adapter.codeEdit'])
    parsed.capabilities.codeEdit = false
    expect(manifest.capabilities.codeEdit).toBe(true)
    expect(adapterCapabilityKeys(validateAdapterManifest({ ...manifest, id: 'other', capabilities: { webSearch: true } }))).not.toContain('adapter.test-adapter.webSearch')
  })
  it.each([undefined, null, 12, '', 'has spaces', 'bad/capability', 'A', 'a'.repeat(65)])('rejects invalid adapter identity %s', id => {
    expect(() => validateAdapterManifest({ ...manifest, id })).toThrow('identity')
  })
  it.each([
    { capabilities: { browser: true } }, { capabilities: { codeEdit: 'yes' } },
    { acpVersions: [] }, { acpVersions: [0] }, { acpVersions: [1.5] },
    { rateLimits: null }, { rateLimits: { requestsPerMinute: 0 } }, { rateLimits: { arbitrary: 1 } },
  ])('rejects unknown or malformed protocol declarations: %j', patch => {
    expect(() => validateAdapterManifest({ ...manifest, ...patch })).toThrow()
  })
})
