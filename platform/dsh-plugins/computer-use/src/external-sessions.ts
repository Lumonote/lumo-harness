/** ACP members own real DSH maintenance Agents; native providers keep their ordinary scope and guards. */
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { ComputerUseCoordinator } from './coordinator.ts'

export interface ExternalComputerSession { id: string; cwd: string }
interface Entry { session: ExternalComputerSession; controller: AbortController; handle?: Promise<AgentHandle>; previous?: Promise<void> }
interface ImageBlock { type: 'image'; attachment: unknown }
interface ImageServices {
  readImage(image: unknown, signal: AbortSignal): Promise<{ data: Uint8Array; ref: { mediaType: string } }>
  readImageRequest(image: unknown, target: unknown, signal: AbortSignal): Promise<{ data: Uint8Array; mediaType: string }>
}
export interface ExternalComputerResult { content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>; isError: boolean }
const supported = (name: string) => name === 'cua' || name === 'cua_run_code' || /^lumo_cua_windows__[A-Za-z0-9_-]+$/u.test(name)

export class ExternalComputerSessions {
  private readonly entries = new Map<string, Entry>()
  private readonly draining = new Map<string, Promise<void>>()
  private readonly owners = new WeakMap<Agent, string>()
  private disposed = false
  private runtime: Context | undefined
  constructor(private readonly ctx: Context, private readonly coordinator: ComputerUseCoordinator) {
    ctx.inject(['agents', 'tools', 'systemPrompt'], scope => {
      this.runtime = scope
      scope.effect(() => async () => { this.runtime = undefined; this.stop(); await Promise.all([...this.draining.values()]) }, 'external computer use: runtime lifecycle')
    })
  }
  private context(): Context { if (!this.runtime) throw Error('COMPUTER_USE_RUNTIME_UNAVAILABLE'); return this.runtime }

  startTurn(session: ExternalComputerSession): void {
    if (this.disposed) return
    if (!/^[^\s\u0000-\u001f\u007f]{1,256}$/u.test(session.id) || !isAbsolute(session.cwd)) throw Error('COMPUTER_USE_INVALID_SESSION')
    if (this.entries.has(session.id)) throw Error('COMPUTER_USE_TURN_ALREADY_RUNNING')
    this.entries.set(session.id, { session, controller: new AbortController(), ...(this.draining.has(session.id) ? { previous: this.draining.get(session.id)! } : {}) })
  }
  sessionFor(agent: Agent | undefined): string | undefined { return agent && this.owners.get(agent) }
  private entry(id: string): Entry {
    const entry = this.entries.get(id)
    if (this.disposed || !entry || entry.controller.signal.aborted) throw Error('COMPUTER_USE_TURN_NOT_RUNNING')
    return entry
  }
  private helper(entry: Entry): Promise<AgentHandle> {
    return entry.handle ??= (async () => {
      await entry.previous
      entry.controller.signal.throwIfAborted()
      const handle = await this.context().agents.create({
        sessionId: SessionId(`lumo-cua-${randomUUID()}`), meta: { cwd: entry.session.cwd }, signal: entry.controller.signal,
        setup: (scope, agent) => {
          this.owners.set(agent, entry.session.id)
          const unbind = this.coordinator.bindExternalAgent(agent, entry.session.id)
          scope.effect(() => () => { unbind(); this.owners.delete(agent) }, 'computer use: external member identity')
          // This Agent has no model input. Explicit maintenance calls use the native registry;
          // the guard below keeps its scoped surface limited to the active computer-use turn.
          scope.tools.guard(execution => {
            if (!supported(execution.name)) return 'COMPUTER_USE_TOOL_NOT_AVAILABLE'
            if (entry.controller.signal.aborted || this.entries.get(entry.session.id) !== entry) return 'COMPUTER_USE_TURN_NOT_RUNNING'
            return this.coordinator.snapshot().authorizedSessionId === entry.session.id ? undefined : 'COMPUTER_USE_SESSION_NOT_AUTHORIZED'
          })
        },
      })
      if (entry.controller.signal.aborted || this.entries.get(entry.session.id) !== entry) { await handle.dispose(); throw Error('COMPUTER_USE_TURN_NOT_RUNNING') }
      return handle
    })()
  }

  async reference(id: string, signal: AbortSignal): Promise<{ instructions: string; tools: Array<{ name: string; description: string; parameters: unknown }> }> {
    signal.throwIfAborted()
    const entry = this.entry(id), { agent } = await this.helper(entry)
    const ctx = this.context()
    const assembly = await ctx.systemPrompt.assemble({ scope: agent })
    signal.throwIfAborted(); entry.controller.signal.throwIfAborted()
    const registry = ctx.tools as unknown as {
      definitions?: (scope: Agent) => readonly ToolDefinition[]
      getAll?: (scope: Agent) => readonly ToolDefinition[]
    }
    const definitions = registry.definitions?.(agent) ?? registry.getAll?.(agent)
    if (!definitions) throw Error('COMPUTER_USE_TOOLS_UNAVAILABLE')
    return { instructions: assembly.sections.filter(section => section.name.startsWith('computer-use:')).map(section => section.text).join('\n\n'),
      tools: definitions.filter(tool => supported(tool.name)).map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters })) }
  }

  async execute(id: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ExternalComputerResult> {
    const entry = this.entry(id)
    if (this.coordinator.snapshot().authorizedSessionId !== id) throw Error('COMPUTER_USE_SESSION_NOT_AUTHORIZED')
    if (!supported(name)) throw Error('COMPUTER_USE_TOOL_NOT_AVAILABLE')
    if ('sandbox_permissions' in args || 'justification' in args) throw Error('COMPUTER_USE_ESCALATION_UNAVAILABLE')
    const { agent } = await this.helper(entry)
    const ctx = this.context()
    const operation = AbortSignal.any([signal, entry.controller.signal])
    operation.throwIfAborted()
    if (!ctx.tools.get(name, agent)) throw Error('COMPUTER_USE_TOOL_NOT_AVAILABLE')
    return agent.runMaintenance(async maintenance => {
      const combined = AbortSignal.any([operation, maintenance])
      const batch = await ctx.agents.withInitiator(agent, () => ctx.tools.execute({ agent, signal: combined,
        calls: [{ type: 'tool-call', id: ToolCallId(randomUUID()), name, arguments: JSON.stringify(args) }] }))
      const result = batch.results[0]?.result
      if (!result) throw Error('COMPUTER_USE_RESULT_MISSING')
      const content: ExternalComputerResult['content'] = []
      const attachments = this.ctx.get('attachments') as ImageServices | undefined
      const programs = this.ctx.get('cuaPrograms') as { screenshotRequestTarget(image: unknown): unknown } | undefined
      for (const block of [...result.content, ...batch.additionalContexts.flatMap(message => message.content)]) {
        if (block.type === 'text') content.push({ type: 'text', text: block.text })
        else if (block.type === 'image') {
          if (!attachments) throw Error('COMPUTER_USE_IMAGE_UNAVAILABLE')
          const attachment = (block as ImageBlock).attachment, target = programs?.screenshotRequestTarget(attachment)
          const image = target === undefined ? await attachments.readImage(attachment, combined).then(image => ({ data: image.data, mediaType: image.ref.mediaType })) : await attachments.readImageRequest(attachment, target, combined)
          content.push({ type: 'image', data: Buffer.from(image.data).toString('base64'), mimeType: image.mediaType })
        }
      }
      combined.throwIfAborted()
      return { content, isError: result.isError }
    })
  }

  endTurn(id: string): Promise<void> {
    const entry = this.entries.get(id)
    if (!entry) return this.draining.get(id) ?? Promise.resolve()
    this.entries.delete(id); entry.controller.abort(new Error('COMPUTER_USE_TURN_FINISHED'))
    const pending = (async () => {
      const handle = await entry.handle?.catch(() => undefined)
      if (handle) {
        handle.agent.cancel({ kind: 'user' })
        await this.coordinator.releaseOwner(handle.agent)
        await handle.dispose()
      }
    })().finally(() => { if (this.draining.get(id) === pending) this.draining.delete(id) })
    this.draining.set(id, pending)
    return pending
  }
  closeSession(id: string): Promise<void> { return this.endTurn(id) }
  stop(): void { for (const id of this.entries.keys()) void this.endTurn(id).catch(error => this.ctx.logger.warn(`电脑操作会话清理失败：${String(error)}`)) }
  async dispose(): Promise<void> { this.disposed = true; this.stop(); await Promise.all([...this.draining.values()]) }
}
