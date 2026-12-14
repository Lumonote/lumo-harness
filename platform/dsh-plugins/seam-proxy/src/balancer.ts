/**
 * 端点池：客户端负载均衡 + 每端点熔断（评审建议的 SeamProxy 形态）。
 *
 * 为什么熔断按**端点**而不是按 seam：一个 3 副本的知识库节点挂了 1 个，
 * 按 seam 熔断会把另外 2 个健康副本一起停掉。故障是节点粒度的，闸门也该是。
 */

export interface EndpointHealth {
  url: string
  state: 'closed' | 'open' | 'half-open'
  failures: number
  openedAt: number
}

export interface BalancerConfig {
  endpoints: string[]
  /** 连续失败多少次打开熔断 */
  failureThreshold?: number
  /** 打开后多久转半开试探（ms） */
  openForMs?: number
  /** 注入时钟（测试用） */
  now?: () => number
}

interface Slot {
  url: string
  failures: number
  openedAt: number
  halfOpen: boolean
  generation: number
}

interface EndpointLease {
  url: string
  succeed(): void
  fail(): void
  release(): void
}

function normalize(url: string): string {
  const parsed = new URL(url)
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('SeamProxy: invalid endpoint')
  }
  return parsed.href.replace(/\/+$/, '')
}

export class Balancer {
  private readonly slots: Slot[]
  private readonly threshold: number
  private readonly openForMs: number
  private readonly now: () => number
  private cursor = 0

  constructor(config: BalancerConfig) {
    if (config.endpoints.length === 0) {
      throw new Error('SeamProxy: endpoints 不能为空')
    }
    this.slots = []
    this.setEndpoints(config.endpoints)
    this.threshold = Math.max(config.failureThreshold ?? 5, 1)
    this.openForMs = Math.max(config.openForMs ?? 10_000, 100)
    this.now = config.now ?? Date.now
  }

  /**
   * 按轮转取下一个可用端点。全部熔断时返回 null ——
   * 此时**不做「反正都坏了就随便挑一个」的兜底**：那会在故障期继续制造超时堆积。
   */
  next(): string | null {
    return this.acquire()?.url ?? null
  }

  /** Reserve an endpoint. Cancellation releases only this call's probe; a
   * stale canceled request cannot release a newer recovery attempt. */
  acquire(excluded?: ReadonlySet<string>): EndpointLease | null {
    const n = this.slots.length
    for (let i = 0; i < n; i++) {
      const slot = this.slots[(this.cursor + i) % n]!
      if (excluded?.has(slot.url) || !this.usable(slot)) continue
      if (slot.failures >= this.threshold) {
        slot.halfOpen = true
        slot.generation++
      }
      this.cursor = (this.cursor + i + 1) % n
      // Results belong to this exact slot and circuit generation. Discovery
      // can remove and later re-add the same URL while a call is in flight.
      const generation = slot.generation
      let settled = false
      const finish = (action: 'success' | 'failure' | 'cancel') => {
        if (settled || slot.generation !== generation) return
        settled = true
        if (action === 'success') this.reset(slot)
        else if (action === 'failure') this.recordFailure(slot)
        else slot.halfOpen = false
      }
      return {
        url: slot.url,
        succeed: () => finish('success'),
        fail: () => finish('failure'),
        release: () => finish('cancel'),
      }
    }
    return null
  }

  hasCandidate(excluded: ReadonlySet<string>): boolean {
    return this.slots.some(slot => !excluded.has(slot.url) && this.usable(slot))
  }

  /** 取所有当前可用端点（重试时用，避免重复挑到同一个坏点）。 */
  candidates(limit: number): string[] {
    const out: string[] = []
    for (let i = 0; i < this.slots.length && out.length < limit; i++) {
      const url = this.next()
      if (!url) break
      if (!out.includes(url)) out.push(url)
    }
    return out
  }

  private usable(slot: Slot): boolean {
    if (slot.failures < this.threshold) return true
    return !slot.halfOpen && this.now() - slot.openedAt >= this.openForMs
  }

  succeed(url: string): void {
    const slot = this.find(url)
    if (slot) this.reset(slot)
  }

  private reset(slot: Slot): void {
    if (slot.failures >= this.threshold) slot.generation++
    slot.failures = 0
    slot.openedAt = 0
    slot.halfOpen = false
  }

  fail(url: string): void {
    const slot = this.find(url)
    if (slot) this.recordFailure(slot)
  }

  private recordFailure(slot: Slot): void {
    if (slot.failures < this.threshold) slot.failures++
    if (slot.failures >= this.threshold) {
      slot.generation++
      slot.openedAt = this.now()
      slot.halfOpen = false
    }
  }

  private find(url: string): Slot | undefined {
    return this.slots.find((s) => s.url === url)
  }

  health(): EndpointHealth[] {
    return this.slots.map((s) => ({
      url: s.url,
      state: s.halfOpen ? 'half-open' : s.failures >= this.threshold ? 'open' : 'closed',
      failures: s.failures,
      openedAt: s.openedAt,
    }))
  }

  /** 热更新端点列表（Nacos watch 下发时调用）。已知端点的健康状态保留。 */
  setEndpoints(urls: string[]): void {
    const normalized = [...new Set(urls.map(normalize))]
    if (normalized.length === this.slots.length && normalized.every((url, i) => url === this.slots[i]?.url)) return
    const kept = new Map(this.slots.map((s) => [s.url, s]))
    this.slots.length = 0
    for (const url of normalized) {
      this.slots.push(kept.get(url) ?? { url, failures: 0, openedAt: 0, halfOpen: false, generation: 0 })
    }
    this.cursor = 0
  }
}
