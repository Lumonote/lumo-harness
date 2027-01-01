import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { fetch, type Response } from 'undici'
import { connectionDispatcher, connectionScope } from './connection-network.ts'
import { isRealmAdmin, readBody, writeJson, type ApiRequest } from './http-runtime.ts'
import { ownerRequest } from './local-owner.ts'
import { recommendSandbox } from './sandbox-placement.ts'

interface Pool {
  id: string; title: string; url: string; token: string; loopback: boolean
  actions?: string[]; hourlyUsd?: Record<string, number>
}
type JsonObject = Record<string, unknown>
type SandboxResult = { status: number; body: JsonObject }
type DispatchResult = SandboxResult & { failedPools?: number }
type Identity = ApiRequest['identity']
const result = (status: number, body: JsonObject): SandboxResult => ({ status, body })
const failure = (status: number, error: string) => result(status, { error })

const namePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/u
const rolePattern = /^[A-Za-z0-9._:-]{1,64}$/u
const userPattern = /^[A-Za-z0-9._:-]{1,128}$/u
const residentPattern = /^lumo-sb-[0-9a-f]{32}$/u
const handoffPattern = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/u
const snapshotPattern = /^snap-[0-9a-f]{32}$/u
const profileActions = new Set([
  'temporary', 'create', 'run', 'destroy', 'pause', 'resume', 'read_file', 'write_file',
  'browser', 'tree', 'import_zip', 'export_zip', 'snapshot', 'restore', 'delete_snapshot',
])
const profileLanguages = new Set(['python', 'node', 'shell', 'python-check', 'wat', 'html-check', 'sql', 'project', 'gpu', 'browser'])
const pressKeys = new Set(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'])
const maxArchive = 4 * 1024 * 1024
const maxTransfer = 6 * 1024 * 1024 // base64-encoded archive plus JSON
const object = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v)
const name = (v: unknown): v is string => typeof v === 'string' && namePattern.test(v)
const only = (obj: JsonObject, ...keys: string[]) => Object.keys(obj).every(k => keys.includes(k))
const fileText = (v: unknown): v is string => typeof v === 'string' && !v.includes('\0') && !/\p{Surrogate}/u.test(v)
const names = (values: unknown, pattern: RegExp): values is string[] =>
  Array.isArray(values) && values.every(v => typeof v === 'string' && pattern.test(v))
const rateTable = (value: unknown): value is Record<string, number> =>
  object(value) && Object.keys(value).length <= 64 && Object.entries(value).every(([key, rate]) =>
    name(key) && typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 && rate <= 1_000_000)

// Only operator-provisioned origins can receive code, credentials or user IDs.
function poolsFor({ identity, config }: ApiRequest): Pool[] {
  const local = config.deploymentMode === 'local'
  const configured: unknown = JSON.parse(process.env.LUMO_SANDBOX_POOLS ?? '[]')
  if (!Array.isArray(configured) || configured.length > 32) throw new Error('Invalid sandbox pools')
  const ids = new Set<string>()
  const allowed: Pool[] = []
  for (const item of configured) {
    if (!object(item) || !only(item, 'id', 'title', 'url', 'token', 'roles', 'users', 'realms', 'projects', 'actions', 'localAccess', 'hourlyUsd') ||
        (item.hourlyUsd !== undefined && !rateTable(item.hourlyUsd)) ||
        !name(item.id) || ids.has(item.id) || typeof item.title !== 'string' || !item.title.trim() ||
        typeof item.url !== 'string' || !/^https?:\/\/[^/?#@\\\s]+\/?$/iu.test(item.url) ||
        typeof item.token !== 'string' || !/^[!-~]{32,}$/u.test(item.token) ||
        (item.localAccess !== undefined && item.localAccess !== 'open' && item.localAccess !== 'restricted') ||
        (item.roles !== undefined && !names(item.roles, rolePattern)) ||
        (item.users !== undefined && !names(item.users, userPattern)) ||
        (item.realms !== undefined && !names(item.realms, userPattern)) ||
        (item.projects !== undefined && !names(item.projects, userPattern)) ||
        (item.actions !== undefined && (!Array.isArray(item.actions) || !item.actions.every(a => profileActions.has(a))))) {
      throw new Error('Invalid sandbox pool')
    }
    ids.add(item.id)
    const url = new URL(item.url)
    const loopback = connectionScope(url) === 'loopback'
    if (!loopback && (url.protocol !== 'https:' || connectionScope(url, url.origin) !== 'private')) {
      throw new Error('Sandbox pool requires a valid HTTPS origin')
    }
    if (local && !loopback) continue
    if (item.realms && !item.realms.includes(identity.realm)) continue
    if (item.projects && (!identity.projectId || !item.projects.includes(identity.projectId))) continue
    const privileged = local ? item.localAccess === 'open' : isRealmAdmin(identity)
    if (privileged || item.roles?.some(role => identity.roles.includes(role)) || item.users?.includes(identity.userId)) {
      allowed.push({ id: item.id, title: item.title, url: url.origin, token: item.token, loopback,
        ...(item.hourlyUsd ? { hourlyUsd: item.hourlyUsd } : {}),
        ...(item.actions ? { actions: item.actions } : {}) })
    }
  }
  return allowed
}

function projectPath(path: unknown): path is string {
  if (!fileText(path) || Buffer.byteLength(path) > 384) return false
  const parts = path.split('/')
  return parts.length <= 24 && parts.every(part => !!part && Buffer.byteLength(part) <= 255 &&
    !/^ |[. ]$|["'\\:*?|<>]|[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/u.test(part))
}

function validBase64(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length % 4) return false
  const bytes = Buffer.from(value, 'base64')
  return bytes.length <= maxArchive && bytes.toString('base64') === value
}

function validBrowser(body: JsonObject): boolean {
  const { event, x, y, text } = body
  const keys = ['action', 'pool', 'confirmed', 'id', 'event']
  if (event === 'screenshot') return only(body, ...keys)
  if (event === 'click' || event === 'scroll') {
    if (!only(body, ...keys, 'x', 'y') || typeof x !== 'number' || typeof y !== 'number' ||
        !Number.isInteger(x) || !Number.isInteger(y)) return false
    return event === 'click' ? x >= 0 && x < 1024 && y >= 0 && y < 640
      : Math.abs(x) <= 2048 && Math.abs(y) <= 2048 && (x !== 0 || y !== 0)
  }
  if (!only(body, ...keys, 'text') || !fileText(text) || !text) return false
  switch (event) {
    case 'html': return !!text.trim()
    case 'type': return Buffer.byteLength(text) <= 4096
    case 'press': return pressKeys.has(text)
    case 'open': {
      if (Buffer.byteLength(text) > 2048 || !/^https?:\/\/[^@/?#\s\\]+(?:[/?#]|$)/iu.test(text) || /[\\\s]/u.test(text)) return false
      const url = URL.parse(text)
      return !!url && !isIP(url.hostname) && /^[a-z0-9.-]+$/u.test(url.hostname) && !/(?:^|\.)localhost\.?$/u.test(url.hostname)
    }
    default: return false
  }
}

function validCommand(body: JsonObject): boolean {
  if (body.action === 'pools') return only(body, 'action')
  if (body.action === 'recommend') {
    return only(body, 'action', 'task', 'pool', 'intent', 'profile', 'auto_snapshot') && fileText(body.task) && !!body.task.trim() &&
      (body.auto_snapshot === undefined || (body.auto_snapshot === true && (body.intent === 'create' || body.intent === 'restore'))) &&
      (body.profile === undefined || name(body.profile)) &&
      (body.intent === undefined || body.intent === 'create' || body.intent === 'temporary' || body.intent === 'restore') &&
      (body.pool === undefined || name(body.pool))
  }
  if (!name(body.pool)) return false
  const resident = typeof body.id === 'string' && residentPattern.test(body.id)
  const keys = ['pool', 'action', 'id', 'confirmed']
  switch (body.action) {
    case 'list': return only(body, 'pool', 'action')
    case 'list_snapshots': return name(body.profile) && only(body, 'pool', 'action', 'profile')
    case 'create':
    case 'restore':
    case 'delete_snapshot': {
      if (!name(body.profile)) return false
      const fields = ['pool', 'action', 'profile', 'confirmed']
      if (body.action !== 'create') {
        if (typeof body.snapshot !== 'string' || !snapshotPattern.test(body.snapshot)) return false
        fields.push('snapshot')
      }
      if (body.action !== 'delete_snapshot' && body.auto_snapshot === true) fields.push('auto_snapshot')
      return only(body, ...fields)
    }
    case 'pause':
    case 'resume':
    case 'snapshot':
    case 'tree':
    case 'export_zip':
    case 'destroy': return resident && only(body, ...keys)
    case 'browser': return resident && validBrowser(body)
    case 'import_zip': return resident && only(body, ...keys, 'archive') && validBase64(body.archive)
    case 'read_file': return resident && projectPath(body.filename) && only(body, ...keys, 'filename')
    case 'write_file': return resident && projectPath(body.filename) && fileText(body.text) && only(body, ...keys, 'filename', 'text')
    case 'run':
      return only(body, ...keys, 'profile', 'code', 'handoff_id') &&
        ((name(body.profile) && body.id === undefined) || (resident && body.profile === undefined)) &&
        fileText(body.code) && body.code.trim() !== '' &&
        (body.handoff_id === undefined || (typeof body.handoff_id === 'string' && handoffPattern.test(body.handoff_id)))
    default: return false
  }
}

function checkedCommand(input: unknown): JsonObject {
  if (!object(input)) throw new Error('Invalid sandbox command')
  const content = input.code ?? input.text ?? input.task
  if (typeof content === 'string' && Buffer.byteLength(content) > 32 * 1024) throw new RangeError('Sandbox content too large')
  if (typeof input.archive === 'string' && Buffer.byteLength(input.archive, 'base64') > maxArchive) throw new RangeError('Sandbox archive too large')
  if (!validCommand(input)) throw new Error('Invalid sandbox command')
  return input
}

// Used before displaying a proposed command. Dispatch always validates again.
export function validateSandboxInput(input: unknown): boolean {
  try {
    const command = checkedCommand(input)
    return (command.confirmed === undefined || typeof command.confirmed === 'boolean') &&
      Buffer.byteLength(JSON.stringify(command)) <= (command.action === 'import_zip' ? maxTransfer : 64 * 1024)
  } catch { return false }
}

function parseCommand(raw: Buffer): JsonObject {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(raw)
  let command: unknown
  try { command = JSON.parse(source) } catch (error) {
    if (raw.length > 64 * 1024) throw new RangeError('Sandbox request too large')
    throw error
  }
  if (!object(command)) throw new Error('Invalid sandbox command')
  if (raw.length > (command.action === 'import_zip' ? maxTransfer : 64 * 1024)) throw new RangeError('Sandbox request too large')
  // Flat command objects have one colon per key outside quoted strings. Count
  // without a regex stack proportional to the size of a base64 ZIP upload.
  let keys = 0
  let quoted = false
  for (let i = 0; i < source.length; ++i) {
    const char = source[i]
    if (quoted && char === '\\') ++i
    else if (char === '"') quoted = !quoted
    else if (!quoted && char === ':') ++keys
  }
  if (keys !== Object.keys(command).length) throw new Error('Ambiguous sandbox command')
  return checkedCommand(command)
}

// Never pass worker internals (credentials, host paths, etc.) back to a browser.
function fields(value: unknown, ...keys: string[]): JsonObject {
  if (!object(value)) throw new Error('Invalid sandbox response')
  const reply: JsonObject = {}
  for (const key of keys) {
    const field = value[key]
    if (typeof field !== 'string' && typeof field !== 'number' && typeof field !== 'boolean') throw new Error('Invalid sandbox field')
    reply[key] = field
  }
  return reply
}

function resident(value: unknown): JsonObject {
  const item = fields(value, 'id', 'profile', 'state', 'created_at', 'expires_at')
  if (object(value) && value.auto_snapshot === true) item.auto_snapshot = true
  if (object(value) && typeof value.occupied_seconds === 'number' &&
      Number.isSafeInteger(value.occupied_seconds) && value.occupied_seconds >= 0) item.occupied_seconds = value.occupied_seconds
  return item
}

function snapshotList(value: JsonObject, requestedProfile: unknown): JsonObject {
  const { snapshots, per_user, available, ttl_seconds } = value
  const count = (n: unknown, min: number, max: number): n is number =>
    typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max
  if (!Array.isArray(snapshots) || !count(per_user, 1, 4096) || snapshots.length > 4096 ||
      !count(available, 0, per_user) || !count(ttl_seconds, 1, 30 * 86400)) throw new Error('Invalid snapshot limits')
  const ids = new Set<string>()
  return { per_user, available, ttl_seconds, snapshots: snapshots.map(item => {
    if (!object(item) || item.profile !== requestedProfile || typeof item.snapshot !== 'string' ||
        !snapshotPattern.test(item.snapshot) || ids.has(item.snapshot) || !count(item.bytes, 1, maxTransfer) ||
        typeof item.created_at !== 'string' || typeof item.expires_at !== 'string' ||
        !(Date.parse(item.expires_at) > Date.parse(item.created_at))) throw new Error('Invalid snapshot metadata')
    ids.add(item.snapshot)
    return fields(item, 'snapshot', 'profile', 'bytes', 'created_at', 'expires_at')
  }) }
}

function profile(value: unknown, pool: Pool): JsonObject {
  if (!object(value) || !name(value.id) || typeof value.language !== 'string' || !profileLanguages.has(value.language)) throw new Error('Invalid sandbox profile')
  const result = fields(value, 'id', 'language', 'cpus', 'memory_mb', 'pids', 'work_mb')
  if (pool.hourlyUsd && Object.hasOwn(pool.hourlyUsd, value.id)) result.hourly_usd = pool.hourlyUsd[value.id]
  if (typeof value.isolation === 'string' && ['container', 'gvisor', 'kata', 'default'].includes(value.isolation)) result.isolation = value.isolation
  if (value.workspace === 'scratch' || value.workspace === 'readonly') result.workspace = value.workspace
  if (value.network === 'none' || value.network === 'internal') result.network = value.network
  if (Number.isFinite(value.timeout_seconds)) result.timeout_seconds = value.timeout_seconds
  if (Number.isFinite(value.output_kb)) result.output_kb = value.output_kb
  for (const key of ['gpus', 'gpu_available', 'warm_ready']) {
    if (Number.isSafeInteger(value[key])) result[key] = value[key]
  }
  if (Array.isArray(value.browser_hosts)) {
    result.browser_hosts = value.browser_hosts.filter(host => typeof host === 'string' && /^[a-z0-9.-]+(?::\d{1,5})?$/iu.test(host))
  }
  if (value.actions !== undefined || pool.actions) {
    // Older gateways without a capability list cannot advertise deletion.
    const actions = value.actions ?? [...profileActions].filter(a => a !== 'delete_snapshot')
    const allowed = Array.isArray(actions) ? actions.filter(a => profileActions.has(a) && (!pool.actions || pool.actions.includes(a))) : []
    result.actions = allowed.filter(a => (a !== 'restore' || allowed.includes('create')) &&
      (a !== 'delete_snapshot' || allowed.includes('snapshot')))
  }
  return result
}

async function readReply(response: Response, command: JsonObject, pool: Pool): Promise<JsonObject> {
  const { action } = command
  const limit = action === 'export_zip' || action === 'browser' || action === 'list_snapshots' ? maxTransfer : 512 * 1024
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Missing sandbox response')
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      throw new Error('Oversized sandbox response')
    }
    chunks.push(value)
  }
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  if (!object(value) || 'error' in value) throw new Error('Invalid sandbox response')
  const warm = typeof value.prewarmed === 'boolean' ? { prewarmed: value.prewarmed } : {}
  switch (action) {
    case 'list':
      if (!Array.isArray(value.profiles) || !Array.isArray(value.residents)) throw new Error('Invalid sandbox list')
      return {
        ...fields(value, 'idle_seconds', 'timeout_seconds', 'capacity', 'used'),
        ...(typeof value.ready_warm === 'number' ? { ready_warm: value.ready_warm } : {}),
        ...(typeof value.available === 'number' ? { available: value.available } : {}),
        ...(value.auto_snapshot_on_idle === true && (!pool.actions || pool.actions.includes('snapshot')) && { auto_snapshot_on_idle: true }),
        ...(value.backend === 'docker' || value.backend === 'kubernetes' ? { backend: value.backend } : {}),
        profiles: value.profiles.map(item => profile(item, pool)),
        residents: value.residents.map(resident),
      }
    case 'browser': {
      if (!validBase64(value.image) || !fileText(value.title)) throw new Error('Invalid browser response')
      const jpeg = Buffer.from(value.image, 'base64')
      if (jpeg.length < 5 || jpeg.readUInt16BE() !== 0xffd8 || jpeg[2] !== 0xff ||
          jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) throw new Error('Invalid browser image')
      if (value.controls !== undefined && (!fileText(value.controls) || Buffer.byteLength(value.controls) > 4096)) {
        throw new Error('Invalid browser controls')
      }
      return { image: value.image, title: value.title, ...(typeof value.controls === 'string' && { controls: value.controls }) }
    }
    case 'tree':
      if (!Array.isArray(value.files) || value.files.length > 1024 || !value.files.every(projectPath)) throw new Error('Invalid project tree')
      return { files: value.files }
    case 'import_zip':
      if (value.imported !== true) throw new Error('ZIP import not acknowledged')
      return { imported: true }
    case 'export_zip':
      if (!validBase64(value.archive)) throw new Error('Invalid ZIP export')
      return { archive: value.archive }
    case 'list_snapshots': return snapshotList(value, command.profile)
    case 'delete_snapshot':
      if (value.removed !== true) throw new Error('Snapshot deletion not acknowledged')
      return { removed: true }
    case 'snapshot':
      if (typeof value.snapshot !== 'string' || !snapshotPattern.test(value.snapshot)) throw new Error('Invalid snapshot')
      return { snapshot: value.snapshot,
        ...(typeof value.expires_at === 'string' && Number.isFinite(Date.parse(value.expires_at)) && { expires_at: value.expires_at }) }
    case 'restore':
    case 'create': return { resident: resident(value.resident), ...fields(value, 'startup_ms'), ...warm }
    case 'destroy': return fields(value, 'removed')
    case 'pause':
    case 'resume': return { resident: resident(value.resident) }
    case 'read_file':
      if (!fileText(value.text) || Buffer.byteLength(value.text) > 32 * 1024) throw new Error('Invalid sandbox file')
      return { text: value.text }
    case 'write_file':
      if (value.written !== true) throw new Error('Sandbox write not acknowledged')
      return { written: true }
    case 'run': return { ...fields(value, 'stdout', 'stderr', 'exit_code', 'truncated', 'startup_ms', 'execution_ms', 'reused'), ...warm }
    default: throw new Error('Unknown sandbox action')
  }
}

// One outcome per dispatch, even when placement queried multiple workers.
// Do not serialize a request, response, exception or identity into the audit.
function audited(identity: Identity, response: DispatchResult, command?: JsonObject): SandboxResult {
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const { status, body, failedPools } = response
  const entry = JSON.stringify({
    event: 'sandbox.audit', at: Date.now(),
    status: status >= 500 ? 'failed' : status >= 400 ? 'denied' : 'succeeded',
    code: status >= 400 ? body.error : 'ok',
    owner: hash([identity.realm, identity.userId]), operation: command?.action ?? 'access',
    ...(command?.pool ? { pool: hash(command.pool) } : {}),
    ...(failedPools ? { failedPools } : {}),
  })
  if (status >= 400 || failedPools) console.warn(entry)
  else console.info(entry)
  return { status, body }
}

async function forward(identity: Identity, pool: Pool, command: JsonObject): Promise<SandboxResult> {
  // A cold Kubernetes run can take 120 s to start and 600 s to execute.
  const signal = AbortSignal.timeout(command.action === 'list' ? 20_000 : command.action === 'list_snapshots' ? 65_000 : 750_000)
  try {
    const response = await fetch(pool.url + '/v1/sandboxes', {
      method: 'POST', redirect: 'error', signal, dispatcher: connectionDispatcher(pool.loopback ? 'loopback' : 'private'),
      body: JSON.stringify(command),
      headers: {
        Authorization: 'Bearer ' + pool.token, 'Content-Type': 'application/json', Accept: 'application/json',
        'X-Lumo-User': identity.userId, 'X-Lumo-Realm': identity.realm,
        ...(identity.roles.length ? { 'X-Lumo-Roles': identity.roles.join(',') } : {}),
        ...(identity.projectId ? { 'X-Lumo-Project': identity.projectId } : {}),
      },
    })
    if (!response.ok) {
      await response.body?.cancel()
      switch (response.status) {
        case 400: return failure(400, 'invalid_sandbox_request')
        case 403: return failure(403, 'sandbox_forbidden')
        case 404: return failure(404, 'sandbox_not_found')
        case 409: return failure(409, 'sandbox_busy')
        case 413: return failure(413, 'invalid_sandbox_request')
        case 429: return failure(429, 'sandbox_quota')
        case 503: return failure(503, 'sandbox_unavailable')
        case 504: return failure(504, 'sandbox_timeout')
        default: return failure(502, 'sandbox_unavailable')
      }
    }
    return result(response.status, await readReply(response, command, pool))
  } catch {
    return signal.aborted ? failure(504, 'sandbox_timeout') : failure(502, 'sandbox_unavailable')
  }
}

async function recommend(identity: Identity, pools: Pool[], task: string, intent?: 'temporary' | 'create' | 'restore', requestedProfile?: string, autoSnapshot = false): Promise<DispatchResult> {
  // Send only an inventory request to workers. Ranking and task text stay here.
  let failedPools = 0
  const inventories = await Promise.all(pools.map(async pool => {
    const { status, body } = await forward(identity, pool, { action: 'list' })
    if (status !== 200 || !Array.isArray(body.profiles)) {
      failedPools++
      return []
    }
    if (typeof body.available === 'number' && body.available <= 0) return []
    const used = Number(body.used)
    const capacity = Number(body.capacity)
    if (!Number.isFinite(used) || !Number.isFinite(capacity) || used > capacity) return []
    return body.profiles.flatMap(profile => {
      if (requestedProfile && profile.id !== requestedProfile) return []
      const gpus = Number(profile.gpus ?? 0)
      const actions = profile.actions ?? ['create', 'temporary']
      if (autoSnapshot && (!body.auto_snapshot_on_idle || !actions.includes('snapshot') ||
          (profile.language !== 'project' && profile.language !== 'gpu'))) return []
      const warm = Number(profile.warm_ready ?? 0)
      if ((intent && !actions.includes(intent)) || (used === capacity && warm <= 0)) return []
      if (typeof profile.gpu_available === 'number' && gpus > profile.gpu_available) return []
      return [{
        pool: pool.id, profile: String(profile.id), language: String(profile.language),
        backend: String(body.backend ?? 'docker'), actions, used, capacity, warm, gpus,
        network: profile.network, browserHosts: profile.browser_hosts, isolation: profile.isolation,
      }]
    })
  }))
  if (failedPools && failedPools === pools.length) return { ...failure(502, 'sandbox_unavailable'), failedPools }
  const chosen = recommendSandbox(task, inventories.flat(), intent)
  const recommendation = chosen ? { pool: chosen.pool, profile: chosen.profile, language: chosen.language, backend: chosen.backend } : null
  return { status: 200, body: { recommendation }, failedPools }
}

function authorizedContext(ctx: ApiRequest): boolean {
  const { config, identity } = ctx
  const local = config.deploymentMode === 'local'
  return (local ? ownerRequest(ctx) : config.deploymentMode === 'cluster' && config.clusterStatus.toLowerCase() === 'ready') &&
    names(identity.roles, rolePattern) && identity.roles.length <= 32 &&
    names([identity.realm, identity.userId], userPattern) && (!identity.projectId || userPattern.test(identity.projectId))
}

// Bind a chat approval to this exact worker, credential and set of permissions.
export function sandboxPoolRevision(ctx: ApiRequest, poolId: string): string | undefined {
  if (!authorizedContext(ctx)) return undefined
  try {
    const pool = poolsFor(ctx).find(item => item.id === poolId)
    if (!pool) return undefined
    return createHash('sha256').update(JSON.stringify([pool, ctx.identity])).digest('hex')
  } catch { return undefined }
}

// HTTP routes and approved chat commands use the same authorization boundary.
export async function dispatchSandbox(ctx: ApiRequest, input: unknown): Promise<SandboxResult> {
  const { identity } = ctx
  if (!authorizedContext(ctx)) return audited(identity, failure(403, 'sandbox_forbidden'))
  let body: JsonObject
  try {
    body = parseCommand(Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input)))
  } catch (err) {
    return audited(identity, failure(err instanceof RangeError ? 413 : 400, 'invalid_sandbox_request'))
  }
  let response: DispatchResult
  try { response = await execute(ctx, body) } catch { response = failure(502, 'sandbox_unavailable') }
  return audited(identity, response, body)
}

async function execute(ctx: ApiRequest, body: JsonObject): Promise<DispatchResult> {
  const { identity } = ctx
  let pools: Pool[]
  try { pools = poolsFor(ctx) } catch { return failure(503, 'sandbox_configuration_invalid') }
  const deny = (reason = 'sandbox_forbidden') => failure(403, reason)
  if (body.action === 'pools') return result(200, { pools: pools.map(({ id, title }) => ({ id, title })) })
  const { pool: poolId, ...command } = body
  const pool = pools.find(item => item.id === poolId)
  if (command.action === 'recommend') {
    if (poolId !== undefined && !pool) return deny()
    const intent = command.intent === 'create' || command.intent === 'temporary' || command.intent === 'restore' ? command.intent : undefined
    return recommend(identity, pool ? [pool] : pools, String(command.task), intent,
      typeof command.profile === 'string' ? command.profile : undefined, command.auto_snapshot === true)
  }
  if (!pool) return deny()
  if (command.action === 'list_snapshots') {
    if (pool.actions && !pool.actions.includes('snapshot') && !pool.actions.includes('restore')) return deny()
  } else if (command.action !== 'list') {
    const action = command.action === 'run' && command.profile ? 'temporary' : String(command.action)
    if (pool.actions && (!pool.actions.includes(action) || (action === 'restore' && !pool.actions.includes('create')))) return deny()
    if (pool.actions && (action === 'delete_snapshot' || command.auto_snapshot) && !pool.actions.includes('snapshot')) return deny()
    if (command.confirmed !== true) return deny('sandbox_confirmation_required')
  }
  return forward(identity, pool, command)
}

export async function handleSandboxRoutes(ctx: ApiRequest): Promise<boolean> {
  const { req, res, pathname } = ctx
  if (pathname !== '/lumo/api/sandboxes') return false
  const fail = (status: number, error: string) => {
    const response = audited(ctx.identity, failure(status, error))
    writeJson(res, status, response.body)
    return true
  }
  if (req.method !== 'POST') return fail(405, 'method_not_allowed')
  if (req.url?.includes('?')) return fail(400, 'invalid_sandbox_request')
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'json_required')
  let raw: Buffer
  try { raw = await readBody(req, maxTransfer) } catch (err) {
    return fail(err instanceof RangeError ? 413 : 400, 'invalid_sandbox_request')
  }
  const { status, body } = await dispatchSandbox(ctx, raw)
  writeJson(res, status, body)
  return true
}
