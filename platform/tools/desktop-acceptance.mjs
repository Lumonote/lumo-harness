import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { verifyWorkbenchAssets } from '../desktop/verify-workbench-assets.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const acceptanceID = /^io\.lumo\.desktop\.acceptance(?:\.[a-z0-9-]+)*$/u
const noArgumentReads = new Set(['settings/describe', 'session/modelCatalog', 'costMeter/getState',
  'dynamicCordisRunner/inventory', 'web/listProviders', 'agentPresets/list', 'permissionPresets/catalog',
  'llm/listProviders', 'llm/listConfigurableProviders'])
const inspectMethods = { Service: 'listService', Event: 'listEvents', Builtin: 'listBuiltins', Slots: 'listSubTree', Theme: 'listTokens' }
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exactKeys = (value, keys) => record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
const boundedText = value => typeof value === 'string' && value.length > 0 && value.length <= 4096
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(value)

function inspectManifest(providers) {
  return Array.isArray(providers) && providers.length <= Object.keys(inspectMethods).length
    && new Set(providers.map(provider => provider?.id)).size === providers.length
    && providers.every(provider => exactKeys(provider, ['id', 'description', 'methods'])
      && Object.hasOwn(inspectMethods, provider.id) && boundedText(provider.description)
      && Array.isArray(provider.methods) && provider.methods.length === 1
      && provider.methods.every(method => exactKeys(method, ['name', 'description', 'inputSchema', 'outputSchema'])
        && method.name === inspectMethods[provider.id] && boundedText(method.description)
        && record(method.inputSchema) && record(method.outputSchema)))
}

/** DSH unary RPC uses POST even for reads (connection/client/rpc.ts and
 * api/gateway/src/client/index.ts). Keep the verified method and named-argument
 * contracts explicit: a write, extra argument or mismatched envelope fails.
 * Inspect metadata is mirrored in memory; the only durable write permitted is
 * acknowledging the pinned preview notice in this run's isolated app data. */
export function classifyAcceptanceRequest({ url: value, method, postData, contentType }, origin) {
  let url
  try { url = new URL(value) } catch { return { action: 'block', reason: 'invalid-url' } }
  if (url.username || url.password) return { action: 'block', reason: 'credentialed-url' }
  if (url.origin !== origin) {
    // dsh-context@0.60.0's default modelPrices loader. Still abort this GET;
    // record it as unavailable external data, never as a successful read.
    return method === 'GET' && url.href === 'https://models.dev/api.json'
      ? { action: 'isolate', reason: 'external-model-price-catalog' }
      : { action: 'block', reason: 'unknown-external-request' }
  }
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return { action: 'allow', reason: 'local-read' }
  if (method !== 'POST' || url.search || url.hash) return { action: 'block', reason: 'unexpected-mutation' }
  if (typeof postData !== 'string' || postData.length > 65536
    || contentType?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') return { action: 'block', reason: 'invalid-json-body' }
  let body
  try { body = JSON.parse(postData) } catch { return { action: 'block', reason: 'invalid-json-body' } }
  if (url.pathname === '/dream-skin/api' && exactKeys(body, ['method']) && body.method === 'get') return { action: 'allow', reason: 'skin-state-read' }
  const endpoint = url.pathname.startsWith('/api/') ? url.pathname.slice(5) : null
  if (!exactKeys(body, ['type', 'rpcId', 'method', 'payload']) || body.type !== 'client-request'
    || typeof body.rpcId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(body.rpcId)
    || body.method !== endpoint || !exactKeys(body.payload, ['args']) || !record(body.payload.args)) return { action: 'block', reason: 'invalid-rpc-envelope' }
  const args = body.payload.args
  // ui-workspace restores its initial selection even behind the management
  // overlay. Abort this known startup write, and never request a login token.
  if (endpoint === 'remoteConnection/loginUrl' && exactKeys(args, [])) return { action: 'isolate', reason: 'startup-login-credential-read' }
  if (endpoint === 'workspace/initializeDefault' && exactKeys(args, [])) return { action: 'isolate', reason: 'startup-default-workspace-initialization' }
  if (endpoint === 'session/create' && exactKeys(args, ['request'])
    && (exactKeys(args.request, ['workspaceId']) || exactKeys(args.request, ['workspaceId', 'sessionId'])
      && typeof args.request.sessionId === 'string' && args.request.sessionId.startsWith('session-') && uuid(args.request.sessionId.slice(8)))
    && uuid(args.request.workspaceId)) return { action: 'isolate', reason: 'startup-empty-session-restore' }
  if (endpoint === 'settings/mutate' && exactKeys(args, ['ns', 'ops', 'expectedRevision'])
    && args.ns === 'ui-settings-general' && Number.isSafeInteger(args.expectedRevision) && args.expectedRevision >= 0
    && Array.isArray(args.ops) && args.ops.length === 1
    && exactKeys(args.ops[0], ['op', 'path', 'value']) && args.ops[0].op === 'set'
    && Array.isArray(args.ops[0].path) && args.ops[0].path.length === 1 && args.ops[0].path[0] === 'welcomeNoticeVersion'
    && args.ops[0].value === '2026-09-28.1') return { action: 'allow', reason: 'isolated-preview-notice-acknowledgement' }
  if (noArgumentReads.has(endpoint) && exactKeys(args, [])) return { action: 'allow', reason: 'rpc-read' }
  if (endpoint === 'session/list' && exactKeys(args, ['_request']) && exactKeys(args._request, [])) return { action: 'allow', reason: 'rpc-read' }
  if (endpoint === 'remoteConnection/status' && exactKeys(args, ['id']) && args.id === null) return { action: 'allow', reason: 'rpc-read' }
  if (endpoint === 'credentials/describe' && exactKeys(args, ['refs']) && Array.isArray(args.refs) && args.refs.length <= 64
    && args.refs.every(ref => typeof ref === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(ref))) return { action: 'allow', reason: 'rpc-read' }
  if (endpoint === 'dynamicCordisRunner/syncInspectManifest' && exactKeys(args, ['providers']) && inspectManifest(args.providers)) return { action: 'allow', reason: 'memory-only-inspect-manifest' }
  return { action: 'block', reason: 'unknown-rpc-or-arguments' }
}

export function parseDesktopAcceptanceOptions(args) {
  const options = { headless: false, timeout: 180000, observe: 2000 }
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--headless') { options.headless = true; continue }
    if (!['--app', '--output', '--timeout-ms', '--observe-ms'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw Error('Use --app <actual acceptance .app> --output <new directory> [--headless] [--timeout-ms N] [--observe-ms N]')
    options[{ '--app': 'app', '--output': 'output', '--timeout-ms': 'timeout', '--observe-ms': 'observe' }[args[i]]] = args[++i]
  }
  assert(options.app && options.output, '--app and --output are required')
  options.timeout = Number(options.timeout)
  assert(Number.isInteger(options.timeout) && options.timeout >= 1000 && options.timeout <= 600000, 'Invalid startup timeout')
  options.observe = Number(options.observe)
  assert(Number.isInteger(options.observe) && options.observe >= 2000 && options.observe <= 60000, 'Observation interval must be 2000–60000 ms')
  return { ...options, app: resolve(options.app), output: resolve(options.output) }
}

export function validateAcceptanceMetadata(info, manifest) {
  assert(acceptanceID.test(info.CFBundleIdentifier), 'Only a dedicated io.lumo.desktop.acceptance bundle may be launched')
  assert(typeof info.CFBundleExecutable === 'string' && /^[a-zA-Z0-9._ -]+$/u.test(info.CFBundleExecutable) && !['.', '..'].includes(info.CFBundleExecutable), 'Invalid app executable')
  assert(manifest.entrypoint === 'lumo-runtime.sh' && /^darwin-(arm64|x64)$/u.test(manifest.target), 'A packaged macOS runtime manifest is required')
  assert(typeof manifest.generatedAt === 'string' && Number.isFinite(Date.parse(manifest.generatedAt)), 'Runtime manifest lacks build evidence')
  assert(/^[a-f0-9]{64}$/u.test(manifest.workbenchClient?.sha256), 'Runtime manifest lacks verified workbench digest')
}

export async function verifyPackagedWorkbench(runtime, expectedDigest) {
  assert(/^[a-f0-9]{64}$/u.test(expectedDigest), 'Runtime manifest lacks verified workbench digest')
  const client = join(runtime, 'node_modules/@lumo/dsh-platform-ui/lib/client.js')
  const stat = await lstat(client)
  assert(stat.isFile() && !stat.isSymbolicLink(), 'Missing regular packaged workbench client')
  const code = await readFile(client)
  const actualDigest = createHash('sha256').update(code).digest('hex')
  assert.equal(actualDigest, expectedDigest, 'Packaged workbench client does not match runtime manifest SHA-256')
  // Older signed clients predate code splitting. New clients bind all local modules.
  if (code.includes('/lumo/api/ui-assets/')) verifyWorkbenchAssets(dirname(client), code.toString('utf8'))
  return actualDigest
}

export function validateHandoff(value) {
  const url = new URL(value.trim())
  assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && !url.username && !url.password, 'Handoff must target this local loopback runtime')
  return url
}

export function redactAcceptanceText(value) {
  return String(value).replace(/https?:\/\/[^\s"'<>]+/gu, value => {
    try { const url = new URL(value); url.search = ''; url.hash = ''; url.username = ''; url.password = ''; return url.href } catch { return '[redacted URL]' }
  }).replace(/((?:token|secret|authorization)\s*[:=]\s*)[^\s,;}]+/giu, '$1[redacted]')
}

/** Deliberately export diagnostic lines only, never configuration dumps or
 * credential-bearing lines. The complete original stays in failed-run data. */
export function safeRuntimeDiagnostics(value) {
  return value.split('\n').filter(line => /(?:error|failed|warn|ENOENT|ERR_|panic|失败|无法|启动)/iu.test(line)
    && !/(?:token|secret|authorization|bearer|api.?key|password|cookie|credential|凭据|密钥|口令)/iu.test(line))
    .slice(-200).map(redactAcceptanceText).join('\n') + '\n'
}

/** Inspect persisted projections after shutdown; export no session contents. */
export function verifyEmptySessionProjection(value) {
  const rows = value?.record?.rows
  const names = ['sessionListMetadata', 'sessionStats', 'tokenUsage', 'costUsage', 'agentTeam', 'subagent', 'inbox', 'contextTimeline', 'modelSelection']
  assert(names.every(name => record(rows?.[name]?.val) && Number.isSafeInteger(rows[name].seq)), 'Session activity evidence is incomplete')
  assert.equal(new Set(names.map(name => rows[name].seq)).size, 1, 'Session projections disagree on sequence')
  const get = name => rows[name].val
  assert(get('sessionListMetadata').blank === true && get('sessionListMetadata').lastPromptAt === null, 'Session contains a prompt')
  assert(['turns', 'steps', 'llmMs', 'toolMs'].every(key => get('sessionStats')[key] === 0) && exactKeys(get('sessionStats').pendingCalls, []), 'Session contains model or tool activity')
  assert(['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'].every(key => get('tokenUsage').totals?.[key] === 0), 'Session contains token usage')
  assert(['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'cost'].every(key => get('costUsage').totals?.[key] === 0), 'Session contains costs')
  assert.deepEqual(get('agentTeam').tasks, [], 'Session contains team tasks')
  assert(exactKeys(get('subagent'), []), 'Session contains subagent activity')
  for (const key of ['next-turn', 'next-step']) assert.deepEqual(get('inbox')[key], [], 'Session contains queued work')
  for (const key of ['requests', 'events', 'fileOps']) assert.deepEqual(get('contextTimeline')[key], [], 'Session contains conversation activity')
  assert.equal(get('modelSelection').lastUsed, null, 'Session used a model')
}

async function auditSessionActivity(data) {
  const directory = join(data, 'dsh/storages/session_projcache/sessions')
  const entries = await readdir(directory, { withFileTypes: true })
  const files = entries.filter(entry => entry.name.endsWith('.json'))
  assert(files.length > 0, 'Missing native startup session evidence')
  for (const file of files) {
    assert(file.isFile() && !file.isSymbolicLink(), 'Unexpected session evidence file')
    verifyEmptySessionProjection(JSON.parse(await readFile(join(directory, file.name), 'utf8')))
  }
  return { sessions: files.length, allBlank: true, modelAndToolActivity: false, teamTasks: 0, tokens: 0, cost: 0, scope: 'persisted-projections-after-shutdown' }
}

function processes() {
  return execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,lstart='], { encoding: 'utf8' }).split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/u.exec(line)
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), started: match[3] }] : []
  })
}

async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function packagedApp(app) {
  const root = await realpath(app)
  assert(root.endsWith('.app'), 'Expected an actual .app bundle')
  const info = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(root, 'Contents/Info.plist')], { encoding: 'utf8' }))
  const runtime = join(root, 'Contents/Resources/runtime')
  const rawManifest = await readFile(join(runtime, 'runtime-manifest.json'))
  const manifest = JSON.parse(rawManifest)
  validateAcceptanceMetadata(info, manifest)
  await verifyPackagedWorkbench(runtime, manifest.workbenchClient.sha256)
  const executable = join(root, 'Contents/MacOS', info.CFBundleExecutable)
  for (const path of [executable, join(runtime, 'node'), join(runtime, manifest.entrypoint), join(runtime, 'dsh-node/src/index.ts')]) {
    const stat = await lstat(path)
    assert(stat.isFile() && !stat.isSymbolicLink(), `Missing packaged file: ${basename(path)}`)
  }
  return { root, executable, info, manifest, digest: createHash('sha256').update(rawManifest).digest('hex') }
}

async function loadChromium() {
  const require = createRequire(resolve(here, '../package.json'))
  const modulePath = process.env.LUMO_PLAYWRIGHT_MODULE || require.resolve('playwright')
  return (await import(pathToFileURL(resolve(modulePath)).href)).chromium
}

/** Launches the built binary and its bundled runtime. No source fixture or
 * response mocks are used. Chromium exercises the same live loopback runtime;
 * this does not certify native WebKit rendering or model/tool execution. */
export async function runDesktopAcceptance(options, { chromium } = {}) {
  assert(process.platform === 'darwin', 'Actual .app acceptance requires macOS')
  const app = await packagedApp(options.app)
  const data = join(homedir(), 'Library/Application Support', app.info.CFBundleIdentifier)
  assert(!existsSync(data), 'Acceptance data directory already exists; choose a new acceptance bundle identifier')
  chromium ??= await loadChromium()
  await mkdir(options.output, { recursive: false, mode: 0o700 })
  const claim = randomUUID(), marker = join(data, '.acceptance-owner')
  await mkdir(data, { recursive: false, mode: 0o700 })
  await writeFile(marker, claim, { mode: 0o600 })
  const report = { schema: 'lumo-desktop-acceptance/v1', environment: 'actual-packaged-app', app: app.root,
    identifier: app.info.CFBundleIdentifier, manifestSHA256: app.digest, runtime: { version: app.manifest.version, target: app.manifest.target, generatedAt: app.manifest.generatedAt, workbenchSHA256: app.manifest.workbenchClient.sha256 },
    startedAt: new Date().toISOString(), status: 'failed', checks: [], pageErrors: [], blockedRequests: [], isolatedNetworkRequests: [], isolatedStartupRequests: [], allowedPostRequests: [],
    limitations: ['The actual app shell and bundled runtime are launched; browser screenshots use Chromium against that runtime, not native WebKit.', 'Browser routing restricts requests; it does not intercept native WebView traffic. Native first launch can initialize default workspace and empty session metadata.', 'UI checks and the preview-notice acknowledgement only; no group creation, model calls, native OS actions, live CI integrations or system sleep are exercised.'] }
  let child, browser, tracker, interrupted = false, launchError
  const owned = new Map()
  const capture = () => {
    const rows = processes()
    const current = new Map(rows.map(row => [row.pid, row.started]))
    let added = true
    while (added) { added = false; for (const row of rows) if (!owned.has(row.pid) && (row.pid === child?.pid && child.exitCode === null && child.signalCode === null || owned.has(row.parent) && current.get(row.parent) === owned.get(row.parent))) { owned.set(row.pid, row.started); added = true } }
    return rows
  }
  const interrupt = () => { interrupted = true }
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt)
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SSL_CERT_FILE', 'SSL_CERT_DIR'].includes(key)))
    env.LUMO_LOCAL_WEB_PORT = String(await freePort())
    env.LUMO_RUNTIME_HEALTH_PORT = String(await freePort())
    child = spawn(app.executable, [], { cwd: app.root, env, detached: true, stdio: 'ignore' })
    child.once('error', error => { launchError = error })
    capture(); tracker = setInterval(() => { try { capture() } catch (error) { launchError = error } }, 250); tracker.unref()
    const handoff = join(data, 'runtime/web-url'), deadline = Date.now() + options.timeout
    let entry
    while (Date.now() < deadline) {
      if (interrupted) throw Error('Acceptance interrupted')
      if (launchError || child.exitCode !== null || child.signalCode !== null) throw Error('Acceptance app exited before readiness')
      try { const stat = await lstat(handoff); assert(stat.isFile() && !stat.isSymbolicLink() && stat.size < 8192); entry = validateHandoff(await readFile(handoff, 'utf8')); break } catch (error) { if (error.code !== 'ENOENT') throw error }
      await delay(250)
    }
    assert(entry, 'Timed out waiting for packaged runtime web-url handshake')
    report.origin = entry.origin
    const health = await fetch(entry.origin, { redirect: 'manual', signal: AbortSignal.timeout(10000) })
    await health.body?.cancel()
    assert(health.status >= 200 && health.status < 500, `Runtime HTTP unavailable (${health.status})`)
    report.checks.push({ name: 'fresh-handshake-and-http', status: 'passed', httpStatus: health.status })
    browser = await chromium.launch({ headless: options.headless === true, ...(process.env.LUMO_PLAYWRIGHT_EXECUTABLE ? { executablePath: process.env.LUMO_PLAYWRIGHT_EXECUTABLE } : {}) })
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' })
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url())
      const decision = classifyAcceptanceRequest({ url: request.url(), method: request.method(), postData: request.postData(), contentType: request.headers()['content-type'] }, entry.origin)
      const evidence = { method: request.method(), path: url.pathname, reason: decision.reason }
      if (decision.action === 'isolate') {
        const events = url.origin === entry.origin ? report.isolatedStartupRequests : report.isolatedNetworkRequests
        events.push({ ...evidence, origin: url.origin, outcome: 'blocked-by-network-isolation' })
        return route.abort('blockedbyclient')
      }
      if (decision.action === 'block') { report.blockedRequests.push(evidence); return route.abort('blockedbyclient') }
      if (request.method() === 'POST') report.allowedPostRequests.push(evidence)
      return route.continue()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(30000)
    page.on('pageerror', error => report.pageErrors.push(redactAcceptanceText(error.message)))
    const managementEntry = new URL(entry.href)
    managementEntry.searchParams.set('lumo', 'market')
    try { await page.goto(managementEntry.href, { waitUntil: 'domcontentloaded' }) } catch { throw Error('Runtime authentication navigation failed') }
    // Cookie exchange precedes API reads. Never persist token URLs or storageState.
    const response = await context.request.get(new URL('/lumo/api/overview', entry.origin).href)
    assert(response.ok() && !response.headers()['x-lumo-acceptance-fixture'], `Actual runtime overview failed (${response.status()})`)
    const overview = await response.json()
    assert(overview.deployment?.mode === 'local', 'Expected packaged local mode')
    report.checks.push({ name: 'authenticated-local-overview', status: 'passed' })
    if (new URL(page.url()).searchParams.get('lumo') !== 'market') await page.goto(new URL('/?lumo=market', entry.origin).href, { waitUntil: 'domcontentloaded' })
    await page.locator('.lumo-workbench[data-lumo-view="market"]').waitFor({ state: 'visible' })
    const preview = page.getByRole('dialog', { name: /^(Preview Notice|预览版说明)$/u })
    await preview.waitFor({ state: 'visible' })
    await preview.getByRole('button', { name: /^(Continue|继续)$/u }).click()
    await preview.waitFor({ state: 'hidden' })
    // The account prompt follows the preview once provider metadata loads.
    // Close it without entering credentials or starting authentication.
    const signIn = page.getByRole('dialog', { name: 'Get started', exact: true })
    await signIn.waitFor({ state: 'visible' })
    await signIn.getByRole('button', { name: 'Close', exact: true }).click()
    await signIn.waitFor({ state: 'hidden' })
    // Dismiss the cost-meter tip through its close button. Unlike its two
    // preference buttons, this stores only a browser-local dismissal flag.
    const sidebarTip = page.getByRole('dialog', { name: 'A lighter sidebar', exact: true })
    if (await sidebarTip.isVisible()) {
      await sidebarTip.getByRole('button', { name: 'Dismiss guide', exact: true }).click()
      await sidebarTip.waitFor({ state: 'hidden' })
    }
    report.checks.push({ name: 'first-launch-notices-dismissed', status: 'passed' })
    await page.getByRole('navigation', { name: '管理分类', exact: true }).waitFor()
    await page.screenshot({ path: join(options.output, 'management.png') })
    const navigation = page.getByRole('navigation', { name: '管理分类', exact: true })
    await navigation.getByRole('button', { name: '本机状态', exact: true }).click()
    const category = page.getByRole('region', { name: '本机状态', exact: true })
    await category.waitFor({ state: 'visible' })
    await category.getByRole('region', { name: '代码变更审阅', exact: true }).waitFor({ state: 'visible' })
    assert(await category.getByRole('button', { name: '读取变更', exact: true }).isDisabled(), 'Empty Diff session should not be readable')
    assert.equal(await navigation.getByRole('button', { name: '本机状态', exact: true }).getAttribute('aria-current'), 'page')
    await page.screenshot({ path: join(options.output, 'management-category.png') })
    const diff = category.getByRole('region', { name: '代码变更审阅', exact: true })
    await diff.scrollIntoViewIfNeeded()
    await diff.screenshot({ path: join(options.output, 'diff-review-empty.png') })
    report.checks.push({ name: 'actual-workbench-read-only-navigation', status: 'passed', category: 'local', diffEntry: 'visible' })
    // Leave the real native window available briefly for visual observation.
    await delay(options.observe ?? 2000)
    if (interrupted) throw Error('Acceptance interrupted')
    if (launchError || child.exitCode !== null || child.signalCode !== null) throw Error('Acceptance app exited during observation')
    const ready = await context.request.get(new URL('/lumo/api/overview', entry.origin).href)
    assert(ready.ok() && !ready.headers()['x-lumo-acceptance-fixture'], `Runtime stopped after navigation (${ready.status()})`)
    assert.equal((await ready.json()).deployment?.mode, 'local', 'Runtime deployment changed during observation')
    assert.deepEqual(await page.locator('.lumo-workbench').getByRole('alert').allTextContents(), [], 'Workbench rendered an error during observation')
    assert.deepEqual(report.pageErrors, [], 'Browser emitted unhandled errors')
    assert.deepEqual(report.blockedRequests, [], 'Read-only navigation attempted a write or external request')
    report.checks.push({ name: 'app-and-runtime-survived-observation', status: 'passed', observedMs: options.observe ?? 2000 })
    report.status = 'passed'
    return report
  } catch (error) { report.error = redactAcceptanceText(error.message ?? error); throw Error(report.error) }
  finally {
    await browser?.close().catch(() => {})
    if (child?.pid) {
      capture(); clearInterval(tracker)
      const stop = signal => { for (const row of processes().reverse()) if (owned.get(row.pid) === row.started) { try { process.kill(row.pid, signal) } catch {} } }
      stop('SIGTERM')
      for (let i = 0; i < 20 && processes().some(row => owned.get(row.pid) === row.started); i++) await delay(250)
      stop('SIGKILL'); await delay(250)
      report.processCleanup = !processes().some(row => owned.get(row.pid) === row.started)
    }
    if (report.processCleanup === false) { report.status = 'failed'; report.error = 'Owned app processes did not exit' }
    if (report.status === 'passed') {
      try {
        report.sessionActivity = await auditSessionActivity(data)
        report.checks.push({ name: 'persisted-sessions-remain-empty', status: 'passed' })
      } catch (error) { report.status = 'failed'; report.error = redactAcceptanceText(error.message ?? error) }
    }
    if (report.status !== 'passed') {
      const log = await readFile(join(data, 'runtime.log'), 'utf8').catch(() => '')
      await writeFile(join(options.output, 'runtime-diagnostics.log'), safeRuntimeDiagnostics(log), { mode: 0o600 })
    }
    // Failed starts keep their isolated runtime log for diagnosis. Never copy
    // raw logs, token-bearing handshake files or browser storage into evidence.
    if (report.status === 'passed' && await readFile(marker, 'utf8').catch(() => '') === claim) { await rm(data, { recursive: true }); report.dataCleanup = true }
    else { report.dataRetained = data }
    report.finishedAt = new Date().toISOString()
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt)
    await writeFile(join(options.output, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { const report = await runDesktopAcceptance(parseDesktopAcceptanceOptions(process.argv.slice(2))); console.log(JSON.stringify(report, null, 2)); if (report.status !== 'passed') process.exitCode = 1 }
  catch (error) { console.error(redactAcceptanceText(error.message ?? error)); process.exitCode = 1 }
}
