import type { Context } from '@deepseek-ai/cordis'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createServer, type Server } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import { restoreClaimed } from '../../control/src/actuation.ts'
import type { AgentHealth, PowerEventSeam, RuntimeAssignment, RuntimeHealthSeam } from '../../../shared/seam-contracts/runtime-health.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { powerEvent: PowerEventSeam; runtimeHealth: RuntimeHealthSeam }
}
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:lumo/runtime-checkpoint': { reason: 'power-suspend' | 'power-resume' | 'node.agent.hung'; at: number }
  }
}
export interface ResilienceConfig { port: number; token: string; schedulerUrl?: string; controlPlaneToken?: string }
export const Config: z<ResilienceConfig> = z.object({ port: z.number().required(), token: z.string().required(), schedulerUrl: z.string(), controlPlaneToken: z.string() })
interface Entry { agent: Agent; lastActivity: number; hung: boolean; resume: boolean; assignment?: RuntimeAssignment; activeTools: number; suspendedDuringTool: boolean; reported?: boolean }

/** All hooks are public DSH events. Suspension never discards the claimed inbox.
 * A watchdog cancellation is not proof that execution stopped: the result path
 * waits for whenIdle before making a retryable receipt. */
export class RuntimeResilience implements PowerEventSeam, RuntimeHealthSeam {
  private readonly entries = new Map<string, Entry>()
  private sleeping = false
  private wake?: () => void
  private waking: Promise<void> = Promise.resolve()
  private transition: Promise<void> = Promise.resolve()
  private resuming?: Promise<void>
  constructor(private readonly ctx: Context, private readonly config: Partial<ResilienceConfig> = {}, private readonly now = Date.now) {}
  get suspended() { return this.sleeping }
  created(agent: Agent) { this.entries.set(String(agent.id), { agent, lastActivity: this.now(), hung: false, resume: false, activeTools: 0, suspendedDuringTool: false }) }
  disposed(id: string) { this.entries.delete(id) }
  touch(id: string) { const entry = this.entries.get(id); if (entry && !entry.hung) entry.lastActivity = this.now() }
  toolStarted(id: string) { const entry = this.entries.get(id); if (entry) { entry.activeTools++; this.touch(id) } }
  toolFinished(id: string) { const entry = this.entries.get(id); if (entry) { entry.activeTools = Math.max(0, entry.activeTools - 1); this.touch(id) } }
  bind(id: string, assignment: RuntimeAssignment) { const entry = this.entries.get(id); if (entry) entry.assignment = assignment }
  isHung(id: string) { return this.entries.get(id)?.hung === true }
  snapshot(): AgentHealth[] { return [...this.entries].map(([sessionId, e]) => ({ sessionId, state: this.sleeping ? 'suspended' : e.hung ? 'hung' : e.agent.status, lastActivity: e.lastActivity, ...(e.hung ? { quiescent: e.agent.status === 'idle' } : {}), ...(e.assignment ? { assignment: e.assignment } : {}) })) }
  waitUntilResumed() { return this.waking }
  suspend(): Promise<void> {
    if (this.sleeping) return this.transition
    this.sleeping = true
    this.waking = new Promise(resolve => { this.wake = resolve })
    for (const entry of this.entries.values()) {
      entry.suspendedDuringTool = entry.activeTools > 0
      entry.resume = entry.agent.status === 'running' || (entry.agent.inbox.nextTurn.length > 0 || entry.agent.inbox.nextStep.length > 0)
      appendPluginRecord(entry.agent.session, 'plugin:lumo/runtime-checkpoint', { reason: 'power-suspend', at: this.now() })
      if (entry.agent.status === 'running') entry.agent.cancel({ kind: 'hook', reason: 'power-suspend' }, { keepInbox: true })
    }
    this.transition = this.transition.catch(() => {}).then(async () => {
      const persistence = this.ctx.get('sessionPersistence') as { flush(): Promise<void> } | undefined
      const replication = this.ctx.get('sessionLogReplication') as { flush(): Promise<void> } | undefined
      await persistence?.flush(); await replication?.flush()
    })
    return this.transition
  }
  resume(): Promise<void> {
    if (this.resuming) return this.resuming
    if (!this.sleeping) return this.transition
    const run = this.transition.catch(() => {}).then(async () => {
      const journal = this.ctx.get('recovery') as { orphans(ref: string): Promise<unknown[]> } | undefined
      const ready: Entry[] = []
      for (const [id, entry] of this.entries) {
        await entry.agent.whenIdle()
        // Unknown external effects stay parked. Recovery must be explicit.
        if (entry.resume && ((!journal && entry.suspendedDuringTool) || (journal && (await journal.orphans(id)).length))) {
          entry.resume = false
          this.ctx.logger.warn('runtime: power resume parked %s because tool effects are unresolved', id)
        }
        appendPluginRecord(entry.agent.session, 'plugin:lumo/runtime-checkpoint', { reason: 'power-resume', at: this.now() })
        entry.lastActivity = this.now()
        if (entry.resume && !entry.hung) ready.push(entry)
        entry.resume = false
        entry.suspendedDuringTool = false
      }
      this.sleeping = false
      for (const entry of ready) entry.agent.steer(createUserMessage({ content: [{ type: 'text', text: '主机已从休眠恢复。请依据当前会话记录继续尚未完成的任务；不要重复已经完成的外部操作。' }], source: { kind: 'user' } }))
      this.wake?.(); this.wake = undefined
    })
    this.transition = run
    this.resuming = run.finally(() => { this.resuming = undefined })
    return this.resuming
  }
  async hung(id: string): Promise<void> {
    const entry = this.entries.get(id)
    if (!entry || this.sleeping || (!entry.hung && entry.agent.status !== 'running')) return
    if (!entry.hung) {
    entry.hung = true
    appendPluginRecord(entry.agent.session, 'plugin:lumo/runtime-checkpoint', { reason: 'node.agent.hung', at: this.now() })
    entry.agent.cancel({ kind: 'hook', reason: 'node.agent.hung' }, { keepInbox: true })
    }
    if (!entry.reported && entry.assignment && this.config.schedulerUrl && this.config.controlPlaneToken) {
      const response = await fetch(`${this.config.schedulerUrl.replace(/\/+$/u, '')}/v1/nodes/${encodeURIComponent(entry.assignment.nodeId)}/agent-hung`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.config.controlPlaneToken, 'x-lumo-realm': entry.assignment.realm },
        body: JSON.stringify({ task_id: entry.assignment.taskId, attempt: entry.assignment.attempt, last_activity: entry.lastActivity }),
      })
      await response.body?.cancel()
      if (!response.ok) throw new Error(`Scheduler hung report refused: HTTP ${response.status}`)
      entry.reported = true
    }
  }
}

export async function apply(ctx: Context, config: ResilienceConfig): Promise<void> {
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535 || config.token.length < 32) throw new Error('Runtime health requires a valid port and a random secret of at least 32 characters')
  const runtime = new RuntimeResilience(ctx, config)
  ctx.provide('powerEvent', runtime); ctx.provide('runtimeHealth', runtime)
  ctx.on('agent/created', ({ agent }) => { runtime.created(agent) })
  ctx.on('agent/disposed', ({ agent }) => { runtime.disposed(String(agent.id)) })
  ctx.on('agent/status', ({ agent }) => { runtime.touch(String(agent.id)) })
  ctx.on('agent/assistant-stream', ({ agent }) => { runtime.touch(String(agent.id)) })
  ctx.on('session/event', session => { runtime.touch(String(session.id)) })
  ctx.on('tools/execute', async (exec, next) => {
    const id = (exec as { agent?: { id: string } }).agent?.id
    if (!id) return next()
    runtime.toolStarted(String(id))
    try { return await next() } finally { runtime.toolFinished(String(id)) }
  })
  ctx.on('agent/pre-step', async (payload, next) => {
    if (runtime.suspended) { restoreClaimed(payload.agent, payload.messages, payload.step); return { kind: 'reject' } }
    runtime.touch(String(payload.agent.id))
    return next()
  })
  const expected = Buffer.from('Bearer ' + config.token)
  const server: Server = createServer((req, res) => {
    const presented = Buffer.from(req.headers.authorization ?? '')
    if (presented.length !== expected.length || !timingSafeEqual(expected, presented)) { res.writeHead(401).end(); return }
    const url = new URL(req.url ?? '/', 'http://localhost')
    const action = async () => {
      if (req.method === 'GET' && url.pathname === '/health') return { sessions: runtime.snapshot(), suspended: runtime.suspended }
      if (req.method === 'POST' && url.pathname === '/suspend') { await runtime.suspend(); return { suspended: true } }
      if (req.method === 'POST' && url.pathname === '/resume') { await runtime.resume(); return { suspended: false } }
      if (req.method === 'POST' && url.pathname === '/hung' && url.searchParams.get('session')) { await runtime.hung(url.searchParams.get('session')!); return { accepted: true } }
      res.writeHead(404).end(); return undefined
    }
    void action().then(value => { if (!res.writableEnded) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)) } }).catch(error => { ctx.logger.warn('runtime health action failed: %s', error); if (!res.writableEnded) res.writeHead(503).end() })
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(config.port, '127.0.0.1', resolve) })
  ctx.effect(() => () => { server.closeAllConnections?.(); server.close() })
}
export default apply
