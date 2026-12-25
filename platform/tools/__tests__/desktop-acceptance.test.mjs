import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { classifyAcceptanceRequest, parseDesktopAcceptanceOptions, redactAcceptanceText, safeRuntimeDiagnostics, validateAcceptanceMetadata, validateHandoff, verifyEmptySessionProjection, verifyPackagedWorkbench } from '../desktop-acceptance.mjs'

const manifest = { entrypoint: 'lumo-runtime.sh', target: 'darwin-x64', generatedAt: '2026-12-08T08:00:00Z', workbenchClient: { sha256: 'a'.repeat(64) } }
const origin = 'http://127.0.0.1:12345'
const rpc = (endpoint, args = {}) => ({ url: `${origin}/api/${endpoint}`, method: 'POST', contentType: 'application/json',
  postData: JSON.stringify({ type: 'client-request', rpcId: '01234567-0123-4123-8123-0123456789ab', method: endpoint, payload: { args } }) })
test('actual DSH read-only POST RPC envelopes and skin reads are allowed', () => {
  for (const endpoint of ['settings/describe', 'session/modelCatalog', 'costMeter/getState', 'dynamicCordisRunner/inventory', 'web/listProviders', 'agentPresets/list', 'permissionPresets/catalog', 'llm/listProviders', 'llm/listConfigurableProviders']) {
    assert.equal(classifyAcceptanceRequest(rpc(endpoint), origin).action, 'allow', endpoint)
    assert.equal(classifyAcceptanceRequest(rpc(endpoint, { write: true }), origin).action, 'block', endpoint)
  }
  for (const [endpoint, args] of [['session/list', { _request: {} }], ['remoteConnection/status', { id: null }], ['credentials/describe', { refs: ['DEEPSEEK_API_KEY'] }]]) {
    assert.equal(classifyAcceptanceRequest(rpc(endpoint, args), origin).action, 'allow', endpoint)
    assert.equal(classifyAcceptanceRequest(rpc(endpoint, { ...args, mutate: true }), origin).action, 'block', endpoint)
  }
  assert.equal(classifyAcceptanceRequest({ url: `${origin}/dream-skin/api`, method: 'POST', contentType: 'application/json; charset=utf-8', postData: '{"method":"get"}' }, origin).action, 'allow')
})
test('inspect synchronization permits only known read-only provider metadata', () => {
  const provider = { id: 'Service', description: 'Read Service contracts', methods: [{ name: 'listService', description: 'List services', inputSchema: { type: 'object' }, outputSchema: { description: 'directory' } }] }
  const classify = providers => classifyAcceptanceRequest(rpc('dynamicCordisRunner/syncInspectManifest', { providers }), origin)
  assert.deepEqual(classify([provider]), { action: 'allow', reason: 'memory-only-inspect-manifest' })
  assert.equal(classify([]).action, 'allow')
  for (const providers of [[provider, provider], [{ ...provider, id: 'runCode' }], [{ ...provider, source: 'execute()' }], [{ ...provider, methods: [{ ...provider.methods[0], name: 'execute' }] }], [{ ...provider, methods: [{ ...provider.methods[0], handler: 'execute()' }] }]]) {
    assert.equal(classify(providers).action, 'block')
  }
})
test('only the pinned preview acknowledgement may mutate isolated settings', () => {
  const args = { ns: 'ui-settings-general', ops: [{ op: 'set', path: ['welcomeNoticeVersion'], value: '2026-09-28.1' }], expectedRevision: 0 }
  assert.deepEqual(classifyAcceptanceRequest(rpc('settings/mutate', args), origin), { action: 'allow', reason: 'isolated-preview-notice-acknowledgement' })
  for (const changed of [
    { ...args, ns: 'credentials' }, { ...args, expectedRevision: -1 }, { ...args, expectedRevision: null },
    { ...args, ops: [...args.ops, ...args.ops] }, { ...args, extra: true },
    { ...args, ops: [{ ...args.ops[0], path: ['developerTools'] }] },
    { ...args, ops: [{ ...args.ops[0], value: 'arbitrary' }] },
    { ...args, ops: [{ ...args.ops[0], op: 'unset' }] },
  ]) assert.equal(classifyAcceptanceRequest(rpc('settings/mutate', changed), origin).action, 'block')
})
test('writes, malformed bodies, envelope mismatches and extra arguments remain blocked', () => {
  const valid = rpc('settings/describe')
  const malformed = JSON.parse(valid.postData)
  malformed.method = 'settings/update'
  const requests = [
    rpc('settings/update'), rpc('session/create'), rpc('dynamicCordisRunner/invoke'), rpc('costMeter/resetHistory'),
    rpc('remoteConnection/status', { id: 'existing-invitation' }), rpc('session/list', { _request: { cursor: 'unexpected' } }),
    rpc('credentials/describe', { refs: ['bad-reference'] }), rpc('credentials/describe', { refs: Array(65).fill('KEY') }),
    { ...valid, postData: JSON.stringify(malformed) }, { ...valid, postData: '{broken' }, { ...valid, postData: '[]' },
    { ...valid, postData: ' '.repeat(65537) }, { ...valid, postData: null }, { ...valid, contentType: 'text/plain' },
    { ...valid, url: `${valid.url}?method=settings/update` }, { ...valid, method: 'DELETE' },
    { ...valid, postData: JSON.stringify({ ...JSON.parse(valid.postData), authorization: 'unexpected' }) },
    { url: `${origin}/dream-skin/api`, method: 'POST', contentType: 'application/json', postData: '{"method":"set","patch":{}}' },
    { url: `${origin}/dream-skin/api`, method: 'POST', contentType: 'application/json', postData: '{"method":"get","patch":{}}' },
  ]
  for (const request of requests) assert.equal(classifyAcceptanceRequest(request, origin).action, 'block', request.url)
})
test('external price catalog is explicitly isolated while unknown external traffic fails', () => {
  assert.deepEqual(classifyAcceptanceRequest({ url: 'https://models.dev/api.json', method: 'GET' }, origin), { action: 'isolate', reason: 'external-model-price-catalog' })
  for (const url of ['https://models.dev/api.json?secret=private', 'http://models.dev/api.json', 'https://other.invalid/api.json', 'https://models.dev/models.json', 'https://user:secret@models.dev/api.json']) {
    assert.equal(classifyAcceptanceRequest({ url, method: 'GET' }, origin).action, 'block')
  }
  assert.equal(classifyAcceptanceRequest({ url: 'https://models.dev/api.json', method: 'POST' }, origin).action, 'block')
  assert.equal(classifyAcceptanceRequest({ url: `${origin}/lumo/api/overview`, method: 'GET' }, origin).action, 'allow')
})
test('known startup session restoration and login credentials are aborted, never allowed', () => {
  const workspaceId = '01234567-0123-4123-8123-0123456789ab'
  for (const request of [{ workspaceId }, { workspaceId, sessionId: `session-${workspaceId}` }]) {
    assert.deepEqual(classifyAcceptanceRequest(rpc('session/create', { request }), origin), { action: 'isolate', reason: 'startup-empty-session-restore' })
  }
  assert.deepEqual(classifyAcceptanceRequest(rpc('remoteConnection/loginUrl'), origin), { action: 'isolate', reason: 'startup-login-credential-read' })
  assert.deepEqual(classifyAcceptanceRequest(rpc('workspace/initializeDefault'), origin), { action: 'isolate', reason: 'startup-default-workspace-initialization' })
  assert.equal(classifyAcceptanceRequest(rpc('workspace/initializeDefault', { cwd: '/tmp' }), origin).action, 'block')
  for (const request of [{ workspaceId: '../outside' }, { workspaceId, sessionId: 'arbitrary' }, { workspaceId, cwd: '/tmp' }, { workspaceId, agentPreset: 'codex' }]) {
    assert.equal(classifyAcceptanceRequest(rpc('session/create', { request }), origin).action, 'block')
  }
  assert.equal(classifyAcceptanceRequest(rpc('remoteConnection/loginUrl', { id: 'invite' }), origin).action, 'block')
})
test('only a dedicated acceptance app with packaged build evidence can launch', () => {
  assert.doesNotThrow(() => validateAcceptanceMetadata({ CFBundleIdentifier: 'io.lumo.desktop.acceptance', CFBundleExecutable: 'lumo-desktop' }, manifest))
  for (const identifier of ['io.lumo.desktop', 'another.product', 'io.lumo.desktop.acceptanceevil']) {
    assert.throws(() => validateAcceptanceMetadata({ CFBundleIdentifier: identifier, CFBundleExecutable: 'lumo-desktop' }, manifest))
  }
  assert.throws(() => validateAcceptanceMetadata({ CFBundleIdentifier: 'io.lumo.desktop.acceptance', CFBundleExecutable: '../Lumo' }, manifest))
  assert.throws(() => validateAcceptanceMetadata({ CFBundleIdentifier: 'io.lumo.desktop.acceptance', CFBundleExecutable: 'Lumo' }, { ...manifest, workbenchClient: {} }))
})
test('packaged workbench bytes must match the manifest, rejecting stale or missing bundles', async t => {
  const runtime = await mkdtemp(join(tmpdir(), 'lumo-acceptance-digest-'))
  t.after(() => rm(runtime, { recursive: true, force: true }))
  const client = join(runtime, 'node_modules/@lumo/dsh-platform-ui/lib/client.js')
  const current = 'export const build = "current"\n'
  const digest = createHash('sha256').update(current).digest('hex')
  await assert.rejects(verifyPackagedWorkbench(runtime, digest), { code: 'ENOENT' })
  await mkdir(dirname(client), { recursive: true })
  await writeFile(client, current)
  assert.equal(await verifyPackagedWorkbench(runtime, digest), digest)
  await writeFile(client, 'export const build = "stale"\n')
  await assert.rejects(verifyPackagedWorkbench(runtime, digest), /does not match runtime manifest SHA-256/u)
  await rm(client)
  const linked = join(runtime, 'external-client.js')
  await writeFile(linked, current)
  await symlink(linked, client)
  await assert.rejects(verifyPackagedWorkbench(runtime, digest), /Missing regular packaged workbench client/u)
})
test('startup options are explicit and bounded', () => {
  assert.equal(parseDesktopAcceptanceOptions(['--app', '/tmp/Lumo Acceptance.app', '--output', '/tmp/new-evidence', '--headless']).headless, true)
  for (const args of [[], ['--app', '/tmp/A.app'], ['--app', '/tmp/A.app', '--output', '/tmp/out', '--timeout-ms', '0'], ['--fixture']]) assert.throws(() => parseDesktopAcceptanceOptions(args))
})
test('handshake can only target an uncredentialed loopback origin', () => {
  assert.equal(validateHandoff('http://127.0.0.1:12345/?token=private').origin, 'http://127.0.0.1:12345')
  for (const url of ['https://outside.invalid/?token=x', 'http://localhost:1234', 'http://user:secret@127.0.0.1:1234', 'file:///tmp/x']) assert.throws(() => validateHandoff(url))
})
test('error reports remove URL query, fragments and named tokens', () => {
  const text = redactAcceptanceText('Failed https://user:secret@host:1234/?token=private#secret token=abc authorization=BearerSecret')
  for (const secret of ['private', 'secret', 'abc', 'BearerSecret']) assert.equal(text.includes(secret), false)
})
test('failure diagnostic export omits credentials and configuration, retaining useful startup errors', () => {
  const result = safeRuntimeDiagnostics('configuration={private:true}\nWARN token=do-not-export\nError: API_KEY private\nError: Cannot find package module-x\nWARN fetch https://host/path?token=private\n')
  assert.equal(result.includes('private'), false)
  assert.equal(result.includes('configuration'), false)
  assert.match(result, /Cannot find package module-x/u)
})
test('native session evidence must be complete and reject model, tool or team activity', () => {
  const values = {
    sessionListMetadata: { blank: true, lastPromptAt: null }, sessionStats: { turns: 0, steps: 0, llmMs: 0, toolMs: 0, pendingCalls: {} },
    tokenUsage: { totals: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    costUsage: { totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0 } },
    agentTeam: { tasks: [] }, subagent: {}, inbox: { 'next-turn': [], 'next-step': [] },
    contextTimeline: { requests: [], events: [], fileOps: [] }, modelSelection: { lastUsed: null },
  }
  const valid = { record: { rows: Object.fromEntries(Object.entries(values).map(([name, val]) => [name, { seq: 2, val }])) } }
  assert.doesNotThrow(() => verifyEmptySessionProjection(valid))
  for (const change of [
    rows => { delete rows.tokenUsage }, rows => { rows.sessionStats.seq = 3 },
    rows => { rows.sessionStats.val.llmMs = 1 }, rows => { rows.tokenUsage.val.totals.outputTokens = 1 },
    rows => { rows.costUsage.val.totals.cost = 0.001 }, rows => { rows.agentTeam.val.tasks.push({}) },
    rows => { rows.subagent.val.child = {} }, rows => { rows.contextTimeline.val.requests.push({}) },
    rows => { rows.inbox.val['next-turn'].push({}) }, rows => { rows.sessionListMetadata.val.blank = false },
  ]) {
    const changed = structuredClone(valid)
    change(changed.record.rows)
    assert.throws(() => verifyEmptySessionProjection(changed))
  }
})
