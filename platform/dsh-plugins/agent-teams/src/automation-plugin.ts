import type { Context } from '@deepseek-ai/cordis'
import type { AgentTeamsConfig } from './index.ts'
import type { ThreadRow } from './thread.ts'
import type { ThreadRoundRunner } from './threads.ts'
import { createHttpThreadRegistry } from './thread-registry.ts'
import { createThreadControl } from './thread-control.ts'
import { createLocalThreadRunner, threadRoundRunId } from './thread-runner.ts'
import { openAutomationStore, type AutomationStore } from './automation-store.ts'
import { createAutomationTriggers, automationTriggerHandler, loadTriggerMemory } from './automation-trigger.ts'
import { automationManagementHandler } from './automation-management-http.ts'
import { SessionOwnerClient } from '../../../shared/session-owners.ts'
import { boundedJSON } from '../../../shared/session-execution.ts'
import type { SessionMeterScope } from '../../../shared/seam-contracts/meter-attribution.ts'
import type { SessionLogQuerySeam } from '../../../shared/seam-contracts/session-query.ts'
import type { StorageFacetLike } from './store.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { automationManagement: { realm: string; userId: string; projectId: string; list(): Promise<unknown>; get(id: string): Promise<unknown>; manage(id: string, value: unknown): Promise<unknown> } }
}

/** Trusted deployment bindings reuse governed Thread authorization and its
 * durable create/resume receipts, without needing a live browser coordinator. */
export function installAutomationTriggers(ctx: Context, config: AgentTeamsConfig, realm: string): void {
  if (!config.automationTriggers?.bindings.length) return
  const binding = config.threadExecution
  if (!binding?.sessionControlUrl || !config.controlPlaneToken || !config.actingUserId || !config.nodeId || !config.workspaceRoot || !config.collaboratorUrl || !config.storageBackend) throw new Error('Automation triggers require fixed Thread execution, owner registry and durable storage')
  const owner = new SessionOwnerClient(binding.sessionControlUrl, config.controlPlaneToken)
  const registry = createHttpThreadRegistry({ baseUrl: config.collaboratorUrl, controlPlaneToken: config.controlPlaneToken, realm, userId: config.actingUserId })
  let store: AutomationStore | undefined
  let runner: ThreadRoundRunner | undefined
  const admissions = new Map<string, (hash: string) => Promise<void>>()
  const capabilities = new WeakSet<object>()
  const shutdown = new AbortController()
  const checkOwner = async (session: string, thread: ThreadRow) => {
    const value = await owner.get(realm, session)
    if (value.state !== 'active' || value.owner_user_id !== config.actingUserId || value.project_id !== binding.projectId
      || thread.realm !== realm || thread.project_id !== binding.projectId || thread.node_id !== config.nodeId) throw new Error('Automation session ownership or placement changed')
  }
  const service = createAutomationTriggers({
    ...config.automationTriggers,
    store: () => store,
    ready: () => { if (!runner || shutdown.signal.aborted) throw new Error('Automation Thread runner unavailable') },
    thread: id => registry.get(id),
    authorize: thread => checkOwner(thread.session_ref, thread),
    authorizeMemory: checkOwner,
    async nextAttempt(thread) {
      const response = await fetch(`${config.collaboratorUrl!.replace(/\/+$/u, '')}/threads/${encodeURIComponent(thread.id)}/rounds/latest`, {
        redirect: 'error', signal: AbortSignal.timeout(5000), headers: { authorization: `Bearer ${config.controlPlaneToken}`, 'x-lumo-realm': realm, 'x-lumo-user': config.actingUserId! },
      })
      if (response.status === 404) { await response.body?.cancel(); return 1 }
      if (!response.ok) { await response.body?.cancel(); throw new Error('Thread round cursor unavailable') }
      const row = await boundedJSON(response)
      if (row.thread_id !== thread.id || row.realm !== realm || row.owner_user_id !== config.actingUserId || row.state !== 'completed' || row.cleanup_pending === true || !Number.isSafeInteger(row.attempt) || Number(row.attempt) < 1 || Number(row.attempt) >= 2147483647) throw new Error('Thread previous round is not settled')
      return Number(row.attempt) + 1
    },
    async reconcile(thread, receipt, roundHash) {
      const runId = threadRoundRunId(thread.id, { task_id: thread.task_id, attempt: receipt.attempt }, realm)
      const response = await fetch(`${config.collaboratorUrl!.replace(/\/+$/u, '')}/threads/${encodeURIComponent(thread.id)}/rounds/${runId}`, {
        redirect: 'error', signal: AbortSignal.timeout(5000), headers: { authorization: `Bearer ${config.controlPlaneToken}`, 'x-lumo-realm': realm, 'x-lumo-user': config.actingUserId! },
      })
      if (response.status === 404) { await response.body?.cancel(); return undefined }
      if (!response.ok) { await response.body?.cancel(); throw new Error('Automation receipt unavailable') }
      const row = await boundedJSON(response)
      if (row.thread_id !== thread.id || row.realm !== realm || row.owner_user_id !== config.actingUserId || row.attempt !== receipt.attempt || row.run_id !== runId || row.request_hash !== roundHash) throw new Error('Automation receipt identity differs')
      if (row.cleanup_pending === true || !['completed', 'failed', 'cancelled'].includes(String(row.state))) return undefined
      if (typeof row.summary !== 'string') throw new Error('Invalid automation receipt summary')
      return { state: row.state === 'completed' ? 'completed' : 'failed', runId, summary: row.summary }
    },
    query: () => ctx.get('sessionLogQuery') as SessionLogQuerySeam | undefined,
    async run(thread, attempt, prompt, recordAdmission) {
      if (!runner) throw new Error('Automation Thread runner unavailable')
      const runId = threadRoundRunId(thread.id, { task_id: thread.task_id, attempt }, realm)
      const parent = {}; capabilities.add(parent); admissions.set(runId, recordAdmission)
      try { return await runner.start({ thread, round: { task_id: thread.task_id, attempt }, prompt, parent, signal: shutdown.signal }) }
      finally { capabilities.delete(parent); admissions.delete(runId) }
    },
  })
  ctx.inject(['storage', `storage.backend.${config.storageBackend}`], storageCtx => {
    const facet = (storageCtx.get('storage') as { backend: { get(name: string): StorageFacetLike } }).backend.get(config.storageBackend!)
    storageCtx.effect(() => {
      let closed = false
      const opened = openAutomationStore(facet, realm, config.storageBackend === 'pg').then(value => { if (!closed) store = value; return value })
      void opened.catch(error => ctx.logger.error('Automation storage unavailable: %s', error))
      return async () => { closed = true; store = undefined; await (await opened)?.close() }
    })
  })
  ctx.inject(['agents', 'sessionPersistence', 'meteringScope'], runtime => {
    const meter = runtime.get('meteringScope') as SessionMeterScope
    const control = createThreadControl({ baseUrl: config.collaboratorUrl!, token: config.controlPlaneToken!, realm, userId: config.actingUserId!, binding, registry, owner,
      verifyParent: input => typeof input.parent === 'object' && input.parent !== null && capabilities.has(input.parent) })
    const mounted = createLocalThreadRunner({ ctx: runtime, realm, nodeId: config.nodeId!, workspaceRoot: config.workspaceRoot!,
      workspace: async thread => (await ctx.agentThreads.materializeWorkspace(thread)).path,
      authorize: control.authorize,
      recoverCleanup: async input => { if (!meter.revoke) throw new Error('Durable metering revocation unavailable'); await control.cleanup(input, session => meter.revoke!(session)) },
      beforeAdmission: async request => { const record = admissions.get(request.runId); if (!record) throw new Error('Automation admission callback unavailable'); await record(request.requestHash) },
      roundStore: control.store, persistence: runtime.sessionPersistence, meterScope: meter, timeoutMs: binding.timeoutMs })
    runner = mounted
    runtime.effect(() => () => { if (runner === mounted) runner = undefined })
  })
  const management = { realm, userId: config.actingUserId!, projectId: binding.projectId, list: service.management.list, get: service.management.get, manage: (id: string, value: unknown) => service.management.manage(id, value, async (ref, selected) => {
      const thread = await registry.get(selected.threadId)
      if (!thread) throw Error('Automation Thread unavailable')
      return loadTriggerMemory(ref, thread, selected, { bindings: [], store: () => store, thread: registry.get, authorize: thread => checkOwner(thread.session_ref, thread), authorizeMemory: checkOwner, query: () => ctx.get('sessionLogQuery') as SessionLogQuerySeam | undefined, clusterId: config.automationTriggers?.clusterId, run: async () => { throw Error('Memory preview cannot execute') } })
    }) }
  ctx.provide('automationManagement', management)
  ctx.inject(['webServer'], web => {
    const handler = automationTriggerHandler({ token: config.controlPlaneToken!, realm, userId: config.actingUserId!, projectId: binding.projectId, receive: service.receive })
    const manage = automationManagementHandler({ token: config.controlPlaneToken!, ...management })
    web.effect(() => (web.get('webServer') as { register(value: { kind: 'prefix'; path: string; handler: typeof manage }): () => void }).register({ kind: 'prefix', path: '/lumo/runtime/automation-bindings', handler: manage }))
    web.effect(() => (web.get('webServer') as { register(value: { kind: 'prefix'; path: string; handler: typeof handler }): () => void }).register({ kind: 'prefix', path: '/lumo/runtime/automation-triggers', handler }))
  })
  ctx.effect(() => () => shutdown.abort())
}
