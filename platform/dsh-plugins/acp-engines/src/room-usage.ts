import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { JsonRpcConnection, type MessageTransport } from './jsonrpc.ts'
import { engineEnv, type ResolvedEngine } from './registry.ts'

export interface UsageWindow { label: string; usedPercent: number; resetsAt?: string }
export interface EngineUsage { engineId: string; plan?: string; windows: UsageWindow[]; updatedAt?: string; reason?: string }
export interface RoomUsage { engines: EngineUsage[] }

type Quota = Omit<EngineUsage, 'engineId'>
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

const plans = new Map(Object.entries({
  free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', pro_lite: 'Pro Lite', team: 'Team', business: 'Business',
  enterprise: 'Enterprise', edu: 'Edu', business_usage_based: 'Business', enterprise_usage_based: 'Enterprise',
}))

function duration(mins: unknown, fallback: string): string {
  if (typeof mins !== 'number' || !Number.isSafeInteger(mins) || mins <= 0) return fallback
  if (mins === 10080) return '每周'
  if (mins === 1440) return '每天'
  if (mins % 1440 === 0) return `${mins / 1440} 天`
  if (mins % 60 === 0) return `${mins / 60} 小时`
  return `${mins} 分钟`
}

// Project only the documented rate-limit fields. Responses can also contain an
// account ID, credit identifiers, and other information that must stay local.
export function codexQuota(value: unknown): Quota {
  const result = object(value), buckets = object(result.rateLimitsByLimitId)
  const limits = object(buckets.codex ?? result.rateLimits)
  const plan = typeof limits.planType === 'string' ? plans.get(limits.planType) : undefined
  const windows: UsageWindow[] = []
  for (const key of ['primary', 'secondary']) {
    const { usedPercent, windowDurationMins, resetsAt } = object(limits[key])
    if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) continue
    const label = duration(windowDurationMins, key === 'primary' ? '主额度' : '次级额度')
    const reset = typeof resetsAt === 'number' && resetsAt > 0 ? new Date(resetsAt * 1000) : undefined
    windows.push({ label, usedPercent, ...(reset && Number.isFinite(reset.getTime()) ? { resetsAt: reset.toISOString() } : {}) })
  }
  return { windows, ...(plan ? { plan } : {}), ...(windows.length ? { updatedAt: new Date().toISOString() } : { reason: '当前 Codex 账户未提供用量' }) }
}

async function readCodex(open: () => MessageTransport, signal: AbortSignal): Promise<Quota> {
  let rpc: JsonRpcConnection
  try { rpc = new JsonRpcConnection(open()) }
  catch { return { windows: [], reason: '找不到可用的 Codex CLI' } }
  const close = () => rpc.close()
  signal.addEventListener('abort', close, { once: true })
  try {
    await rpc.request('initialize', { clientInfo: { name: 'lumo-acp-engines', title: 'Lumo', version: '0.1.0' } }, 4000)
    rpc.notify('initialized')
    return codexQuota(await rpc.request('account/rateLimits/read', undefined, 8000))
  } catch {
    // The CLI's raw errors may contain private account or local path information.
    return { windows: [], reason: '暂时无法读取用量，请检查 Codex 登录和网络连接' }
  } finally {
    signal.removeEventListener('abort', close)
    close()
  }
}

// agy usage --json reports remaining fractions, not percentages consumed.
// The top-level usage object contains token counts and is unrelated.
export function antigravityQuota(value: unknown): Quota {
  const command = object(object(value).command)
  const { groups } = object(command.data)
  const windows: UsageWindow[] = []
  if (command.name === 'usage' && Array.isArray(groups)) for (const raw of groups.slice(0, 12)) {
    const { name, buckets } = object(raw)
    if (!Array.isArray(buckets)) continue
    const group = typeof name === 'string' && /^[\w /().+-]{1,48}$/u.test(name) ? name.replace(/ Models$/iu, '') : 'Antigravity'
    for (const bucket of buckets.slice(0, 6)) {
      const { window, remaining_fraction: remaining, reset_time: reset } = object(bucket)
      if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue
      const interval = window === 'weekly' ? '每周' : window === 'daily' ? '每天'
        : typeof window === 'string' && /^(?:five_hour|5h|5_hour|five-hour)$/iu.test(window) ? '5 小时' : '额度'
      const epoch = typeof reset === 'string' ? Date.parse(reset) : NaN
      windows.push({ label: `${group} · ${interval}`, usedPercent: Math.round((1 - remaining) * 10000) / 100,
        ...(epoch > 0 ? { resetsAt: new Date(epoch).toISOString() } : {}) })
    }
  }
  return { windows, ...(windows.length ? { updatedAt: new Date().toISOString() } : { reason: '当前 Antigravity 账户未提供用量' }) }
}

async function readAntigravity(resolve: () => ResolvedEngine, signal: AbortSignal): Promise<Quota> {
  try {
    const { definition, bin } = resolve()
    const output = await new Promise<string>((done, reject) => {
      const child = execFile(bin, ['usage', '--json'], {
        cwd: homedir(), env: engineEnv(definition, process.env, dirname(bin)), encoding: 'utf8', windowsHide: true,
        signal, timeout: 12000, maxBuffer: 256 * 1024,
      }, (error, stdout) => error ? reject(error) : done(stdout))
      child.stdin?.end()
    })
    return antigravityQuota(JSON.parse(output))
  } catch {
    return { windows: [], reason: '请检查 Antigravity 登录及 CLI 是否支持 agy usage' }
  }
}

/** Share an in-flight read per provider, never cache a finished result across account changes. */
export class RoomUsageReader {
  private readonly pending = new Map<string, { controller: AbortController; result: Promise<Quota>; readers: number }>()
  constructor(private readonly openCodex: () => MessageTransport, private readonly resolveAntigravity: () => ResolvedEngine) {}

  private async quota(provider: string, signal: AbortSignal): Promise<Quota> {
    if (provider !== 'codex' && provider !== 'antigravity') return { windows: [], reason: '此工具未提供账户用量' }
    if (!this.pending.has(provider)) {
      const controller = new AbortController()
      const result = provider === 'codex' ? readCodex(this.openCodex, controller.signal) : readAntigravity(this.resolveAntigravity, controller.signal)
      this.pending.set(provider, { controller, result, readers: 0 })
    }
    const request = this.pending.get(provider)!
    request.readers++
    const release = () => {
      if (--request.readers === 0 && request === this.pending.get(provider)) {
        this.pending.delete(provider)
        request.controller.abort()
      }
    }
    signal.addEventListener('abort', release, { once: true })
    try { return await request.result }
    finally {
      signal.removeEventListener('abort', release)
      if (!signal.aborted) release()
    }
  }
  close(): void {
    for (const { controller } of this.pending.values()) controller.abort()
    this.pending.clear()
  }
  async read(ids: string[], signal: AbortSignal): Promise<RoomUsage> {
    signal.throwIfAborted()
    const engines = await Promise.all([...new Set(ids)].map(async engineId => ({
      engineId, ...await this.quota(engineId === 'codex-acp' ? 'codex' : engineId, signal),
    })))
    signal.throwIfAborted()
    return { engines }
  }
}
