import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import * as ComputerUse from '../src/index.ts'

const contexts: Context[] = [], folders: string[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(folders.splice(0).map(folder => rm(folder, { recursive: true, force: true })))
})
async function fixture(body: ToolDefinition['execute'] = async () => ({ observed: true })) {
  const ctx = new Context(); contexts.push(ctx)
  const folder = await mkdtemp(join(tmpdir(), 'lumo-external-desktop-')); folders.push(folder)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(ComputerUse, { lockFile: join(folder, 'desktop') })
  const backend = vi.fn(body)
  ctx.tools.register({ name: 'cua', description: 'Fake desktop; no real input', parameters: { type: 'object' },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }, execute: backend })
  ctx.systemPrompt.section({ name: 'computer-use:dsh-cua', order: 200, text: 'Read state, act, verify fresh state.' })
  const external = ctx.lumoComputerUse.external
  expect(external).toBeDefined()
  return { ctx, backend, external, signal: new AbortController().signal, session: { id: 'group-member-a', cwd: folder } }
}

it('runs member desktop calls through real scoped executors and retains the lease until the external turn ends', async () => {
  const f = await fixture()
  f.external.startTurn(f.session)
  expect(await f.external.reference(f.session.id, f.signal)).toMatchObject({ tools: [{ name: 'cua' }], instructions: expect.stringContaining('verify fresh state') })
  expect(f.backend).not.toHaveBeenCalled()
  await expect(f.external.execute(f.session.id, 'cua', { method: 'getState' }, f.signal)).rejects.toThrow('COMPUTER_USE_SESSION_NOT_AUTHORIZED')
  f.ctx.lumoComputerUse.enable(f.session.id)
  const result = await f.external.execute(f.session.id, 'cua', { method: 'getState' }, f.signal)
  expect(result).toMatchObject({ isError: false, content: [{ type: 'text', text: '{"observed":true}' }] })
  expect(f.backend).toHaveBeenCalledOnce()
  expect(f.ctx.lumoComputerUse.snapshot()).toMatchObject({ ownerSessionId: f.session.id, phase: 'running', inFlight: 0 })
  expect(f.ctx.lumoComputerUse.snapshot().events.at(-1)).toMatchObject({ sessionId: f.session.id, state: 'succeeded' })
  expect(() => f.ctx.lumoComputerUse.enable('group-member-b')).toThrow('COMPUTER_USE_BUSY')
  await f.external.endTurn(f.session.id)
  expect(f.ctx.lumoComputerUse.snapshot()).toMatchObject({ phase: 'ready', ownerSessionId: null })
  await expect(f.external.execute(f.session.id, 'cua', {}, f.signal)).rejects.toThrow('COMPUTER_USE_TURN_NOT_RUNNING')
})

it('refuses unrelated tools, sandbox escalation, and another member before dispatch', async () => {
  const f = await fixture(); f.external.startTurn(f.session); f.ctx.lumoComputerUse.enable(f.session.id)
  f.external.startTurn({ ...f.session, id: 'group-member-b' })
  for (const [id, tool, args, error] of [
    [f.session.id, 'shell', {}, 'COMPUTER_USE_TOOL_NOT_AVAILABLE'],
    [f.session.id, 'cua', { sandbox_permissions: 'danger-full-access' }, 'COMPUTER_USE_ESCALATION_UNAVAILABLE'],
    ['group-member-b', 'cua', {}, 'COMPUTER_USE_SESSION_NOT_AUTHORIZED'],
  ] as const) await expect(f.external.execute(id, tool, args, f.signal)).rejects.toThrow(error)
  expect(f.backend).not.toHaveBeenCalled()
})

it('stops active external work and waits for the actual provider to drain', async () => {
  let release!: () => void, executionSignal!: AbortSignal
  const drain = new Promise<void>(done => { release = done })
  const f = await fixture(async (_args, execution) => { executionSignal = execution.signal; await drain; execution.signal.throwIfAborted(); return {} })
  f.external.startTurn(f.session); f.ctx.lumoComputerUse.enable(f.session.id)
  const result = f.external.execute(f.session.id, 'cua', {}, f.signal)
  await vi.waitFor(() => expect(f.backend).toHaveBeenCalledOnce())
  f.ctx.lumoComputerUse.stop()
  expect(executionSignal.aborted).toBe(true)
  let stopped = false
  const stopping = f.external.endTurn(f.session.id).then(() => { stopped = true })
  await Promise.resolve(); expect(stopped).toBe(false)
  expect(f.ctx.lumoComputerUse.snapshot().phase).toBe('stopping')
  release(); await result.catch(() => {}); await stopping
  expect(f.ctx.lumoComputerUse.snapshot()).toMatchObject({ phase: 'disabled', inFlight: 0, ownerSessionId: null })
})

it('retires helper agents on external session close and never dispatches a late creation', async () => {
  const f = await fixture(); f.external.startTurn(f.session)
  await f.external.reference(f.session.id, f.signal)
  const helpers = f.ctx.agents.list()
  expect(helpers).toHaveLength(1)
  expect(f.external.sessionFor(helpers[0])).toBe(f.session.id)
  await f.external.closeSession(f.session.id)
  expect(f.ctx.agents.list()).toHaveLength(0)
  expect(f.external.sessionFor(helpers[0])).toBeUndefined()
  await expect(f.external.reference(f.session.id, f.signal)).rejects.toThrow('COMPUTER_USE_TURN_NOT_RUNNING')
  expect(f.backend).not.toHaveBeenCalled()
})

it('delivers screenshot pixels at the provider coordinate target', async () => {
  const f = await fixture()
  const attachment = { type: 'image', id: 'screen', width: 20, height: 10, mediaType: 'image/png' }
  f.ctx.tools.register({ name: 'cua_run_code', description: 'Fake screenshot program', parameters: { type: 'object' },
    output: { schema: { type: 'object' }, render: () => [{ type: 'image', attachment } as never] }, execute: async () => ({ image: true }) })
  const target = { maxImageBytes: 1000 }, readImage = vi.fn(), readImageRequest = vi.fn(async () => ({ data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }))
  f.ctx.provide('attachments', { readImage, readImageRequest } as never)
  f.ctx.provide('cuaPrograms', { screenshotRequestTarget: () => target } as never)
  f.external.startTurn(f.session); f.ctx.lumoComputerUse.enable(f.session.id)
  expect(await f.external.execute(f.session.id, 'cua_run_code', { code: 'inspect(screen)' }, f.signal)).toEqual({ isError: false, content: [{ type: 'image', data: 'AQID', mimeType: 'image/png' }] })
  expect(readImageRequest).toHaveBeenCalledWith(attachment, target, expect.any(AbortSignal))
  expect(readImage).not.toHaveBeenCalled()
})

it('cancels an unpublished helper and waits for creation to unwind', async () => {
  const f = await fixture()
  let entered!: () => void, release!: () => void
  const enteredPromise = new Promise<void>(resolve => { entered = resolve }), hold = new Promise<void>(resolve => { release = resolve })
  f.ctx.on('agent/created', async () => { entered(); await hold })
  f.external.startTurn(f.session)
  const reference = f.external.reference(f.session.id, f.signal).catch(error => error)
  await enteredPromise
  const closed = f.external.closeSession(f.session.id)
  release(); await closed
  expect(await reference).toBeInstanceOf(Error)
  expect(f.ctx.agents.list()).toHaveLength(0)
  expect(f.backend).not.toHaveBeenCalled()
})
