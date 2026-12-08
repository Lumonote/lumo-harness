import type { SessionMeterScope } from '../../../shared/seam-contracts/meter-attribution.ts'
import { parseProjectWorkspaceBindings } from '../../../shared/seam-contracts/subagent-host.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { AdapterExecutionSeam } from '../../../shared/seam-contracts/adapter-execution.ts'
import type { AdapterCapability } from '../../../shared/seam-contracts/adapter-manifest.ts'
import type { StartChildRequest, ChildResultBody } from '../../../shared/seam-contracts/subagent-host.ts'
import { createAcpEngines, type AcpEngines } from './embed.ts'
import type { SessionScope } from './session-scope.ts'
import type { ContentBlock } from './acp-protocol.ts'

export interface RemoteAdapterRequest extends StartChildRequest { adapterId?: string; requiredAdapterCapabilities?: AdapterCapability[] }

/** ACP tool approvals are never inherited from a remote caller. This headless
 * bridge cancels every native approval; an unattended adapter must be deployed
 * with its own least-privilege native sandbox. Unsupported policies fail closed. */
export function createAdapterExecution(engines: AcpEngines, identityFor: (request: StartChildRequest) => Promise<SessionScope>, timeoutMs = 300_000): AdapterExecutionSeam {
  return { async run({ request, cwd, signal }): Promise<ChildResultBody> {
    const req = request as RemoteAdapterRequest
    const deadline = AbortSignal.timeout(timeoutMs)
    signal = AbortSignal.any([signal, deadline])
    if (!req.adapterId || !cwd) throw new Error('Adapter execution requires an adapter and bound project workspace')
    if (req.handoff || req.recoverySeed || req.parent.sandboxMode || req.parent.approvalPolicy || req.parent.maxTokens) throw new Error('ACP adapter cannot honor native recovery, sandbox, approval or token policies')
    const descriptor = req.descriptor as { mode?: string; persona?: unknown; toolFilter?: unknown } | null
    if (descriptor && (descriptor.mode === 'continuable' || descriptor.persona !== undefined || descriptor.toolFilter !== undefined)) throw new Error('ACP adapter cannot honor native continuation, persona or tool restrictions')
    const scope = await identityFor(req)
    if (scope.realm !== req.realm || !scope.userId || scope.projectId !== req.project?.projectId) throw new Error('Adapter execution owner scope mismatch')
    signal.throwIfAborted()
    let sessionId: string | undefined
    let unsubscribe: (() => void) | undefined
    const rejectAsk = engines.asks.subscribe(event => {
      if (event.type === 'ask.created' && event.ask.source.session_ref === sessionId) engines.asks.cancel(event.ask.id)
    })
    try {
      const session = await engines.host.createSession({ ...scope, engineId: req.adapterId, cwd, ...(req.parent.model ? { modelId: req.parent.model } : {}) }, signal)
      sessionId = session.id
      const manifest = engines.host.adapterManifest(req.adapterId, session.id)
      if (!manifest || (req.requiredAdapterCapabilities ?? []).some(key => manifest.capabilities[key] !== true)) throw new Error('Adapter handshake does not satisfy the placed task')
      const current = await identityFor(req)
      if (current.realm !== scope.realm || current.userId !== scope.userId || current.projectId !== scope.projectId) throw new Error('Adapter execution owner scope changed during initialization')
      signal.throwIfAborted()
      let output = '', size = 0
      const completion = new Promise<ChildResultBody>((resolve, reject) => {
        unsubscribe = engines.host.subscribe(session.id, scope, Number.MAX_SAFE_INTEGER, (_seq, event) => {
          if (event.type === 'message.chunk' && event.role === 'agent') {
            size += Buffer.byteLength(event.text)
            if (size > 1_048_576) { reject(new Error('Adapter output exceeded 1 MiB')); engines.host.terminate(session.id, scope); return }
            output += event.text
          }
          if (event.type === 'turn.ended') {
            if (deadline.aborted) resolve({ runId: req.childId, ok: false, code: 'ADAPTER_TIMEOUT', message: 'Adapter exceeded its execution deadline' })
            else if (signal.aborted) resolve({ runId: req.childId, ok: true, output: [], stopReason: 'aborted' })
            else if (event.stopReason === 'error') resolve({ runId: req.childId, ok: false, code: 'ADAPTER_FAILED', message: event.error ?? 'Adapter execution failed' })
            else resolve({ runId: req.childId, ok: true, output: output ? [{ type: 'text', text: output }] : [], stopReason: event.stopReason === 'end_turn' ? 'completed' : event.stopReason === 'cancelled' ? 'aborted' : event.stopReason === 'refusal' ? 'refusal' : event.stopReason === 'max_tokens' ? 'max-tokens' : 'error' })
          }
          if (event.type === 'session.closed') resolve(deadline.aborted ? { runId: req.childId, ok: false, code: 'ADAPTER_TIMEOUT', message: 'Adapter exceeded its execution deadline' } : { runId: req.childId, ok: signal.aborted, ...(signal.aborted ? { output: [], stopReason: 'aborted' as const } : { code: 'ADAPTER_CLOSED', message: 'Adapter closed before a final result' }) })
        })
      })
      const cancel = () => { engines.host.cancel(session.id, scope); engines.host.terminate(session.id, scope) }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        signal.throwIfAborted()
        const admission = engines.host.prompt(session.id, scope, req.prompt as ContentBlock[], undefined, { clientMessageId: req.childId })
        if (!admission.ok) throw new Error(admission.error)
        return await completion
      } finally { signal.removeEventListener('abort', cancel) }
    } catch (error) {
      if (deadline.aborted) return { runId: req.childId, ok: false, code: 'ADAPTER_TIMEOUT', message: 'Adapter exceeded its execution deadline' }
      throw error
    } finally { unsubscribe?.(); rejectAsk(); if (sessionId) engines.host.terminate(sessionId, scope) }
  } }
}

export function registerAdapterExecution(ctx: Context, env: NodeJS.ProcessEnv = process.env): void {
  if (!env.LUMO_ADAPTER_REGISTRY_URL) return
  const engines = createAcpEngines({ env, ...(env.LUMO_ADAPTER_STATE_PATH ? { recoveryIndexPath: env.LUMO_ADAPTER_STATE_PATH } : {}) })
  if (!engines) throw new Error('Adapter execution requires ACP engines')
  const timeoutMs = Number(env.LUMO_ADAPTER_TIMEOUT_MS ?? 300_000)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 86_400_000) throw new Error('LUMO_ADAPTER_TIMEOUT_MS must be 1000–86400000')
  ctx.provide('adapterExecution', createAdapterExecution(engines, async req => {
    const meter = ctx.get('meteringScope') as SessionMeterScope | undefined
    const authority = meter?.capture?.(req.childId)
    await authority?.assertCurrent()
    const attribution = authority?.attribution ?? meter?.resolve(req.childId)
    if (!req.meteringDelegation || !attribution) throw new Error('Adapter execution requires adopted owner authority')
    return { realm: req.realm, userId: attribution.context.userId, ...(attribution.context.projectId ? { projectId: attribution.context.projectId } : {}) }
  }, timeoutMs))
  let stopped = false, probing = false
  let timer: ReturnType<typeof setInterval> | undefined
  ctx.effect(() => () => { stopped = true; if (timer) clearInterval(timer); engines.cli.dispose(); engines.rooms.dispose(); engines.host.closeAll() }, 'adapter execution lifecycle')
  // Bootstrap the capability inventory before scheduling its first task.
  // Only deployment-bound workspaces are used for a CLI handshake.
  const bootstrap = async () => {
    if (stopped || probing) return
    probing = true
    try {
    await engines.host.refreshAdapters()
    const bindings = parseProjectWorkspaceBindings(JSON.parse(env.LUMO_HOST_PROJECT_BINDINGS ?? '[]'))
    const cwd = bindings.find(binding => binding.realm === env.LUMO_REALM)?.workspaceRoot
    if (!cwd) return
    for (const engine of engines.host.probeStatic().filter(engine => engine.available && engine.launchKind === 'installed')) {
      if (stopped) return
      const result = await engines.host.probe(engine.id, cwd)
      if (!result.available) ctx.logger.warn('Adapter %s handshake failed: %s', engine.id, result.reason)
    }
    } finally { probing = false }
  }
  const discover = () => void bootstrap().catch(error => ctx.logger.warn('Adapter inventory failed: %s', String(error)))
  timer = setInterval(discover, 60_000); timer.unref()
  discover()
}
