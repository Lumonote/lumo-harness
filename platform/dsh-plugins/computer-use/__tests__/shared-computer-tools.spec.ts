import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { UserQuestionService } from '../../user-auth/node_modules/@deepseek-ai/dsh-user-questions/lib/index.js'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as ComputerUse from '../../computer-use/src/index.ts'
import { DualPluginGateway, LocalDecider, handleMcpMessage, type DualHost } from '../../dual-plugins/src/index.ts'
import { SessionAskBroker } from '../../acp-engines/src/permission-asks.ts'
import { installSharedComputerTools, computerSessionActivity } from '../../lumo-ui/src/shared-computer-tools.ts'

const contexts: Context[] = [], folders: string[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); await Promise.all(folders.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const identity = { realm: 'r', userId: 'u', projectId: 'p' }, session = { ...identity, id: 'member-a', engineId: 'fake', engineSessionId: 'native', cwd: '/tmp', state: 'running' as const, createdAt: '' }
async function fixture(approval = false, ready = true) {
  const ctx = new Context(); contexts.push(ctx)
  const directory = await mkdtemp(join(tmpdir(), 'shared-computer-')); folders.push(directory)
  await mountAgentLoopTestDependencies(ctx); await ctx.plugin(AgentLoop, { agents: [] }); await ctx.plugin(ComputerUse, { lockFile: join(directory, 'desktop') })
  const provider = { providerName: ready ? 'dsh-cua' : undefined }
  ctx.provide('computerUse', provider as never)
  const body = vi.fn(async (_args, execution) => {
    if (approval) {
      const answer = await ctx.userQuestions.ask({ agent: execution.agent, signal: execution.signal, questions: [{ id: 'access', question: '允许访问浏览器？', detail: '原生应用访问确认', intent: { kind: 'approval', approve: '允许', reject: '拒绝' }, options: [{ label: '允许' }, { label: '拒绝' }] }] })
      return { choice: answer.answers[0]?.selected[0] }
    }
    return { observed: true }
  })
  if (!ctx.get('userQuestions')) await ctx.plugin(UserQuestionService)
  ctx.tools.register({ name: 'cua', description: 'Fake desktop', parameters: { type: 'object' }, output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] }, execute: body })
  const gateway = new DualPluginGateway({ decider: new LocalDecider() }), asks = new SessionAskBroker()
  const host = { gateway, mcp: {} } as DualHost
  installSharedComputerTools(ctx, host, { ...identity, deploymentMode: 'local' }, () => ({ host: { get: (id, scope) => id === session.id && scope.userId === identity.userId ? session : undefined }, asks }) as never)
  await new Promise(resolve => setTimeout(resolve, 5))
  computerSessionActivity(ctx, session, 'turn.started')
  const call = async (name: string, args = {}, who = { ...identity, sessionRef: session.id }) => {
    const result = handleMcpMessage(gateway, who, { id: 1, method: 'tools/call', params: { name, arguments: args } })
    if (name === 'computer_use_call') {
      // Simulate the human's separate per-operation approval; never approve native app choices here.
      await vi.waitFor(() => expect(gateway.asks.list({ status: 'pending' })).toHaveLength(1))
      gateway.asks.answer(gateway.asks.list({ status: 'pending' })[0]!.id, 'approve_once', who.userId)
    }
    return result
  }
  return { ctx, asks, gateway, body, call, provider }
}

it('offers native computer discovery and calls only for the authenticated running member', async () => {
  const f = await fixture()
  expect(f.gateway.listTools('acp').map(item => item.tool.name)).toEqual(['computer_use_reference', 'computer_use_call'])
  expect(await f.call('computer_use_reference')).toMatchObject({ result: { structuredContent: { tools: [{ name: 'cua' }] } } })
  expect(await f.call('computer_use_call', { name: 'cua', arguments: {} })).toMatchObject({ result: { isError: true } })
  f.ctx.lumoComputerUse.enable(session.id)
  expect(await f.call('computer_use_call', { name: 'cua', arguments: { method: 'getState' } })).toMatchObject({ result: { isError: false, content: [{ type: 'text', text: '{"observed":true}' }] } })
  expect(await f.call('computer_use_call', { name: 'cua', arguments: {} }, { ...identity, userId: 'foreign', sessionRef: session.id })).toMatchObject({ result: { isError: true } })
  computerSessionActivity(f.ctx, session, 'turn.stopping')
  expect(await f.call('computer_use_call', { name: 'cua', arguments: {} })).toMatchObject({ result: { isError: true } })
  expect(f.body).toHaveBeenCalledOnce()
})

it('routes original native application choices to the member permission broker and cancels them on stop', async () => {
  const f = await fixture(true); f.ctx.lumoComputerUse.enable(session.id)
  const response = f.call('computer_use_call', { name: 'cua', arguments: {} })
  await vi.waitFor(() => expect(f.asks.list(identity, { status: 'pending' })).toHaveLength(1))
  const ask = f.asks.list(identity, { status: 'pending' })[0]!
  expect(ask).toMatchObject({ source: { session_ref: session.id }, options: [{ label: '允许' }, { label: '拒绝' }] })
  expect(f.asks.answer(ask.id, ask.options![1]!.id, { ...identity, userId: 'foreign' }).ok).toBe(false)
  expect(f.asks.answer(ask.id, ask.options![1]!.id, identity).ok).toBe(true)
  expect(await response).toMatchObject({ result: { content: [{ type: 'text', text: '{"choice":"拒绝"}' }] } })
  const next = f.call('computer_use_call', { name: 'cua', arguments: {} })
  await vi.waitFor(() => expect(f.asks.list(identity, { status: 'pending' })).toHaveLength(1))
  computerSessionActivity(f.ctx, session, 'turn.stopping')
  await next
  expect(f.asks.list(identity, { status: 'pending' })).toHaveLength(0)
})

it('reads live provider readiness when the driver starts after the workbench', async () => {
  const f = await fixture(false, false)
  expect(await f.call('computer_use_reference')).toMatchObject({ result: { isError: true, content: [{ text: expect.stringContaining('COMPUTER_USE_PROVIDER_UNAVAILABLE') }] } })
  f.provider.providerName = 'dsh-cua'
  expect(await f.call('computer_use_reference')).toMatchObject({ result: { structuredContent: { tools: [{ name: 'cua' }] } } })
})
