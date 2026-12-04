import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentProvider } from '@deepseek-ai/dsh-subagent'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionMeterRegistry } from '../../../shared/seam-contracts/meter-attribution.ts'
import { registerSubagentRemote } from '../src/index.ts'

vi.mock('node:http', async () => {
  const { EventEmitter } = await import('node:events')
  class CallbackServer extends EventEmitter {
    listen() { queueMicrotask(() => this.emit('listening')); return this }
    close() { this.emit('close') }
    closeAllConnections() {}
  }
  return { createServer: () => new CallbackServer() }
})
afterEach(() => vi.restoreAllMocks())

it.each(['late', 'reload', 'missing', 'placement-replace', 'issue-replace'] as const)('resolves and fences current metering service through Cordis lifecycle: %s', async mode => {
  const ctx = new Context()
  let provider!: SubagentProvider
  const starts: Record<string, unknown>[] = []
  let replaceDuringIssue: (() => Promise<void>) | undefined
  const issue = vi.fn(async () => { await replaceDuringIssue?.(); return { id: '12345678-1234-1234-1234-123456789abc' } })
  const store = { issue, adopt: async () => { throw new Error('unused') }, assertActive: async () => {}, release: async () => {} }
  const oldScope = new SessionMeterRegistry(store), newScope = new SessionMeterRegistry(store)
  const currentBinding = { context: { userId: 'alice', projectId: 'project', agentId: 'a', componentId: 'c', feature: 'f' }, traceId: 'trace', budgetScopeRef: 'parent-pool' }
  const initial = mode === 'late' ? undefined : await ctx.plugin((c: Context) => { c.provide('meteringScope', oldScope) })
  ctx.provide('subagents', { registerProvider: (value: SubagentProvider) => { provider = value } })
  ctx.provide('agents', { get: () => undefined })
  ctx.provide('jobControl', { dispatch: async () => ({ allowed: true }) })
  const replace = async () => {
    await initial?.dispose()
    await ctx.plugin((c: Context) => { c.provide('meteringScope', newScope) })
    newScope.bind('parent-sess', currentBinding)
  }
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/v1/placements')) {
      if (mode === 'placement-replace') await replace()
      return Response.json({ node_id: 'N1', attempt: 1 }, { status: 201 })
    }
    if (String(url).endsWith('/subagent/start')) { starts.push(JSON.parse(String(init?.body))); return Response.json({ ok: true }) }
    return Response.json({ state: 'RUNNING' })
  })
  try {
    await ctx.plugin({ inject: ['subagents', 'jobControl', 'agents'], apply: registerSubagentRemote }, { schedulerUrl: 'http://scheduler.invalid', nodeUrls: { N1: 'http://host.invalid' }, hostTokens: { N1: 'token' }, realm: 'dev', callbackPort: 0 })
    if (mode === 'late' || mode === 'reload') await replace()
    else if (mode === 'missing') await initial!.dispose()
    else oldScope.bind('parent-sess', currentBinding)
    if (mode === 'issue-replace') replaceDuringIssue = replace
    const parent = { id: 'parent-sess', options: { provider: 'mock', model: 'mock', maxTokens: 4096, subagentDepth: 2 }, session: { header: { id: 'parent-sess', delegationDepth: 2 }, events: [] }, ctx } as unknown as Agent
    const started = provider.start({ label: 'child', prompt: [{ type: 'text', text: 'child' }], parent, signal: new AbortController().signal, cwd: '/tmp' })
    if (mode === 'late' || mode === 'reload') {
      const run = await started
      void run.result.catch(() => {})
      expect(starts).toHaveLength(1)
      expect(starts[0]?.meteringDelegation).toEqual({ id: '12345678-1234-1234-1234-123456789abc' })
      expect(issue).toHaveBeenCalledTimes(1)
    } else {
      await expect(started).rejects.toThrow(/service (?:is unavailable|was replaced)/)
      expect(starts).toHaveLength(0)
    }
  } finally { await ctx.fiber.dispose() }
})
