import { Readable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { api, type Config } from '../src/index.ts'
import { encodeIdentityAssertion, signIdentityAssertion } from '../src/identity.ts'
import { AgentTeamsQuality } from '../../agent-teams/src/quality.ts'
import { QualityStore } from '../../agent-teams/src/quality-store.ts'
import { artifactDigest, parseSuite } from '../../agent-teams/eval/schema.ts'

const base = '/lumo/api/team-quality', id = '11111111-1111-4111-8111-111111111111'
const config: Config = {
  schedulerUrl: '', projectsUrl: '', flowsUrl: '', connectorUrl: '', governanceUrl: '', registryUrl: '', realm: 'fallback', userId: 'fallback', roles: ['viewer'], projectId: '', deptId: '', controlPlaneToken: '', identityAssertionSecret: 'a'.repeat(32), timeoutMs: 5000,
  deploymentMode: 'cluster', storageBackend: 'postgres', middleware: [], clusterStatus: 'ready', plugins: [], sessionControlUrl: '', desktopHandoffFile: '', skillhubCatalogFile: '', skillhubInstallFile: '', skillhubRoot: '', skillhubCommand: '', skillhubApiBase: '', skillhubSnapshotFile: '',
}
const actor = { realm: 'realm', userId: 'owner', roles: ['realm_admin'] }
const input = { id, suiteId: 'suite', configurationId: 'candidate', repetitions: 2 }
const policy = { schema_version: 'lumo-team-quality-policy/v1', suite_digest: 'a'.repeat(64), configuration_id: 'candidate', configuration_digest: 'b'.repeat(64), min_repetitions: 1, min_success_rate: 1, max_defective_approval_fraction: 0, max_rework_rate: 1, max_p95_ms: 1000, max_microusd_per_success: 100, baseline: null }
function service() {
  const collection = { ...input, state: 'running', realm: actor.realm, ownerUserId: actor.userId, projectId: 'fixed-project', suiteDigest: 'a'.repeat(64), configuration: { id: 'candidate:version', topology: 'pipeline', members: [] } }
  return { scope: vi.fn(() => ({ realm: actor.realm, ownerUserId: actor.userId, projectId: 'fixed-project' })),
    catalog: vi.fn(() => ({ available: true, suites: [{ id: 'suite' }], configurations: [{ id: 'candidate' }] })),
    list: vi.fn(async () => [collection]), start: vi.fn(async () => collection),
    report: vi.fn(async () => ({ collection, metrics: { groups: [] } })), cancel: vi.fn(async () => ({ ...collection, state: 'cancelled' })),
    recommend: vi.fn(async () => ({ eligible: false, advisoryOnly: true, evidenceStatus: 'incomplete-runtime-evidence', gate: { passed: false } })),
  }
}
async function invoke(method: string, path: string, body?: unknown, quality: ReturnType<typeof service> | AgentTeamsQuality | null = service(), identity = actor, signed = true) {
  const encoded = encodeIdentityAssertion({ ...identity, aud: 'lumo-ui', exp: Math.floor(Date.now() / 1000) + 60 })
  const headers = { 'x-lumo-user': 'owner', 'x-lumo-realm': 'realm', 'x-lumo-roles': 'platform_admin', ...(signed ? { 'x-lumo-identity': encoded, 'x-lumo-identity-signature': signIdentityAssertion(encoded, config.identityAssertionSecret) } : {}) }
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]), { method, url: base + path, headers })
  const result = { status: 0, body: undefined as any, headers: {} as Record<string, string> }
  await api(config, undefined, undefined, undefined, undefined, req as never, { setHeader(key: string, value: string) { result.headers[key] = value }, writeHead(status: number) { result.status = status }, end(chunk?: string) { result.body = chunk === undefined ? undefined : JSON.parse(chunk) } } as never, undefined, undefined, undefined, undefined, undefined, undefined, undefined, quality ?? undefined as never)
  return result
}
it('uses verified admin identity and rejects foreign owners or realms before touching the service', async () => {
  const q = service()
  expect((await invoke('GET', '/catalog', undefined, q, actor, false)).status).toBe(401)
  for (const identity of [{ ...actor, roles: ['member'] }, { ...actor, userId: 'other' }, { ...actor, realm: 'other' }]) {
    for (const [method, path, body] of [['GET', '/catalog'], ['GET', '/collections'], ['POST', '/collections', input], ['GET', `/collections/${id}`], ['POST', `/collections/${id}/cancel`, {}], ['POST', '/recommendations', {}]] as const) {
      expect((await invoke(method, path, body, q, identity)).status).toBe(403)
    }
  }
  expect(q.catalog).not.toHaveBeenCalled()
  expect((await invoke('GET', '/catalog', undefined, q)).status).toBe(200)
})
it('starts a durable collection with only fixed catalog IDs and returns its polling location', async () => {
  const q = service(), result = await invoke('POST', '/collections', input, q)
  expect(result.status).toBe(202)
  expect(result.headers.location).toBe(`${base}/collections/${id}`)
  expect(q.start).toHaveBeenCalledWith(input)
  const report = (await invoke('GET', `/collections/${id}`, undefined, q)).body
  expect(report.collection.id).toBe(id)
  expect(report.policyBinding).toEqual({ suite_digest: 'a'.repeat(64), configuration_id: 'candidate:version', configuration_digest: artifactDigest(report.collection.configuration) })
  expect((await invoke('GET', '/collections', undefined, q)).body).toHaveLength(1)
  expect(q.start).toHaveBeenCalledTimes(1)
})
it('preserves duplicate IDs and terminal receipts without authorizing a replacement execution', async () => {
  const q = service()
  expect((await invoke('GET', '/catalog', undefined, null)).status).toBe(503)
  await invoke('POST', '/collections', input, q)
  q.start.mockResolvedValueOnce({ ...input, state: 'completed', realm: actor.realm, ownerUserId: actor.userId, projectId: 'fixed-project' })
  expect((await invoke('POST', '/collections', input, q)).status).toBe(200)
  expect(q.start.mock.calls).toEqual([[input], [input]])
  q.start.mockRejectedValueOnce(new Error('Quality collection id conflicts with its immutable inputs'))
  expect((await invoke('POST', '/collections', { ...input, repetitions: 3 }, q)).status).toBe(409)
})
it('cancels only the explicit collection and preserves its terminal response', async () => {
  const q = service()
  expect((await invoke('POST', `/collections/${id}/cancel`, {}, q)).body.state).toBe('cancelled')
  expect(q.cancel).toHaveBeenCalledWith(id)
  expect(q.start).not.toHaveBeenCalled()
})
it('strictly rejects scope/configuration injection and malformed payloads', async () => {
  const q = service()
  for (const body of [{ ...input, realm: 'other' }, { ...input, ownerUserId: 'other' }, { ...input, projectId: 'other' }, { ...input, configuration: {} }, { ...input, repetitions: 0 }, { ...input, id: 'bad' }, '{broken']) {
    expect((await invoke('POST', '/collections', body, q)).status).toBe(400)
  }
  expect((await invoke('GET', '/catalog?realm=other', undefined, q)).status).toBe(400)
  expect((await invoke('POST', `/collections/${id}/cancel`, { projectId: 'other' }, q)).status).toBe(400)
  expect((await invoke('POST', '/collections', { ...input, suiteId: 'missing' }, q)).status).toBe(400)
  expect(q.start).not.toHaveBeenCalled(); expect(q.cancel).not.toHaveBeenCalled()
})
it('validates the strict recommendation policy and returns advisory evidence only', async () => {
  const q = service()
  expect((await invoke('POST', '/recommendations', { candidateId: id, policy: { ...policy, autoRoute: true } }, q)).status).toBe(400)
  expect(q.recommend).not.toHaveBeenCalled()
  expect((await invoke('POST', '/recommendations', { candidateId: id, policy }, q)).body).toMatchObject({ eligible: false, advisoryOnly: true })
  expect(q.recommend).toHaveBeenCalledWith({ candidateId: id, policy })
  expect(q.start).not.toHaveBeenCalled()
})
it('fails closed on absent runtime, unknown records, wrong methods, oversized bodies and unavailable storage', async () => {
  const q = service()
  expect((await invoke('PUT', '/collections', {}, q)).status).toBe(405)
  expect((await invoke('GET', '/collections/bad%2Fid', undefined, q)).status).toBe(400)
  q.report.mockRejectedValueOnce(new Error('Unknown quality collection'))
  expect((await invoke('GET', `/collections/${id}`, undefined, q)).status).toBe(404)
  expect((await invoke('POST', '/collections', ' '.repeat(70000), q)).status).toBe(413)
  q.start.mockRejectedValueOnce(new Error('Quality collection requires durable storage'))
  expect((await invoke('POST', '/collections', input, q)).status).toBe(503)
})

it('integrates durable start, duplicate admission, cancellation and terminal replay without launching another execution', async () => {
  const records = new Map<string, unknown>()
  const facet = { kv: { open: async () => ({ getRecord: async (table: string, key: string) => structuredClone(records.get(`${table}:${key}`)),
    compareAndSetRecord: async (table: string, key: string, previous: unknown, next: unknown) => { const k = `${table}:${key}`; if (JSON.stringify(records.get(k)) !== JSON.stringify(previous)) return false; records.set(k, structuredClone(next)); return true },
    loadAll: async () => ({ tables: { collections: Object.fromEntries([...records].filter(([key]) => key.startsWith('collections:')).map(([key, value]) => [key.slice(12), value])) }, global: null }), putRecord: async () => {}, deleteRecord: async () => {}, close: async () => {},
  }) } }
  let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  const authorize = vi.fn(async (member?: unknown) => { if (member) await barrier })
  const runtime = { authorize, timeoutMs: 1000 }
  const suite = parseSuite({ schema_version: 'lumo-team-quality-suite/v1', id: 'suite', revision: 1, cases: [{ id: 'case', title: 'case', category: 'business', topology: 'pipeline', task: 'task', context: [{ id: 'source', text: 'public' }], output_contract: 'JSON', expected: { result: true } }] })
  const quality = new AgentTeamsQuality({ runtime: () => runtime as never, store: new QualityStore(() => facet, { realm: 'realm', userId: 'owner', projectId: 'fixed-project' }),
    scope: { realm: 'realm', ownerUserId: 'owner', projectId: 'fixed-project' }, available: () => true, suites: [suite], configurations: [{ id: 'candidate', topology: 'pipeline', members: ['worker', 'reviewer'].map(role => ({ role, provider: 'test', model: 'test', presetId: role, presetRevision: 1, systemPrompt: role, skills: [] })) }] })
  try {
    expect((await invoke('POST', '/collections', input, quality)).status).toBe(202)
    expect((await invoke('POST', '/collections', input, quality)).status).toBe(202)
    expect(authorize.mock.calls.filter(([member]) => member !== undefined)).toHaveLength(1)
    expect((await invoke('POST', '/collections', { ...input, id: '22222222-2222-4222-8222-222222222222' }, quality)).status).toBe(409)
    const cancel = vi.spyOn(quality, 'cancel')
    const cancelling = invoke('POST', `/collections/${id}/cancel`, {}, quality)
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith(id))
    release()
    expect((await cancelling).body.state).toBe('cancelled')
    expect((await invoke('GET', `/collections/${id}`, undefined, quality)).body.collection.state).toBe('cancelled')
    expect((await invoke('POST', '/collections', input, quality)).status).toBe(200)
    expect((await invoke('POST', '/collections', { ...input, repetitions: 3 }, quality)).status).toBe(409)
    expect(authorize.mock.calls.filter(([member]) => member !== undefined)).toHaveLength(1)
  } finally { release(); await quality.dispose() }
})
