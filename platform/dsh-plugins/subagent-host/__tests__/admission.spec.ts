import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { createSubagentHost } from '../src/server.ts'
import { runChild, type RunRegistry } from '../src/run.ts'
import type { StartChildRequest } from '../../../shared/seam-contracts/subagent-host.ts'

const request: StartChildRequest = {
  childId: 'child-1', realm: 'dev', prompt: [{ type: 'text', text: 'work' }],
  descriptor: { version: 2, mode: 'one-shot', provider: 'spawn', label: 'work' },
  parent: { sessionId: 'parent-1', delegationDepth: 0 },
  callbackUrl: 'http://parent/subagent/result/child-1/0123456789abcdef',
  schedulerAttempt: 2, schedulerNodeId: 'N1',
}

function setup() {
  const admitting = Promise.withResolvers<void>(), registering = Promise.withResolvers<void>()
  const admit = vi.fn(() => admitting.promise)
  const register = vi.fn(async () => {
    await registering.promise
    return { jobId: request.childId, sessionRef: 'parent-1', node: 'N1' }
  })
  const deliver = vi.fn(async () => {}), settle = vi.fn(), create = vi.fn()
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const ctx = { logger, jobControlRuntime: { register, settle }, agents: { create }, get: () => undefined } as unknown as Context
  const runs: RunRegistry = new Map()
  const execution = Promise.withResolvers<void>()
  const workspace = Promise.withResolvers<string | undefined>()
  const resolveWorkspace = vi.fn(() => workspace.promise)
  const server = createSubagentHost({
    host: '127.0.0.1', port: 0, maxBodyBytes: 4096, tokens: new Map([['dev', 'token']]),
    callbackOrigins: new Set(['http://parent']), runs, sessionExists: () => false, logger, admit,
    start(req, cancelled) {
      const registered = Promise.withResolvers<void>()
      execution.resolve(runChild(ctx, req, runs, deliver, undefined, { cancelled, resolveWorkspace,
        registration: { ready: registered.resolve, failed: registered.reject } }))
      return registered.promise
    },
  })
  function post(endpoint: 'start' | 'stop', body: unknown) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      method: 'POST', url: '/subagent/' + endpoint, headers: { 'x-lumo-realm': 'dev', 'x-lumo-seam-token': 'token' },
    })
    return new Promise<number>(resolve => {
      let status: number
      server.emit('request', req, { writeHead(code: number) { status = code }, end() { resolve(status) } })
    })
  }
  return { admitting, registering, admit, register, execution, create, deliver, settle, runs, workspace, resolveWorkspace,
    start: () => post('start', request), stop: (attempt = 2, nodeId = 'N1') => post('stop', { childId: request.childId, attempt, nodeId }) }
}

it.each(['admitting', 'registering'])('settles once without creating an Agent when stop wins during %s', async phase => {
  const h = setup(), responded = vi.fn()
  const response = h.start().then(status => { responded(status); return status })
  await vi.waitFor(() => expect(h.admit).toHaveBeenCalledOnce())
  if (phase === 'admitting') expect(await h.stop()).toBe(200)
  h.admitting.resolve()
  await vi.waitFor(() => expect(h.register).toHaveBeenCalledOnce())
  if (phase === 'registering') expect(await h.stop()).toBe(200)
  expect(await h.start()).toBe(400)
  expect(responded).not.toHaveBeenCalled()
  h.registering.resolve()
  expect(await response).toBe(200)
  await h.execution.promise
  expect(h.deliver).toHaveBeenCalledExactlyOnceWith(request, expect.objectContaining({ stopReason: 'aborted' }))
  expect(h.settle).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ status: 'killed' }))
  expect(h.create).not.toHaveBeenCalled()
  expect(h.runs.size).toBe(0)
})

it('does not acknowledge failed registration or execute any prompt', async () => {
  const h = setup()
  h.admitting.resolve()
  const response = h.start()
  await vi.waitFor(() => expect(h.register).toHaveBeenCalledOnce())
  h.registering.reject(new Error('database unavailable'))
  expect(await response).toBe(500)
  await h.execution.promise
  expect(h.deliver).toHaveBeenCalledExactlyOnceWith(request, expect.objectContaining({ ok: false }))
  expect(h.create).not.toHaveBeenCalled()
  expect(h.runs.size).toBe(0)
})

it('ignores an obsolete stop and returns as soon as the current handle is registered', async () => {
  const h = setup()
  h.admitting.resolve()
  const response = h.start()
  await vi.waitFor(() => expect(h.register).toHaveBeenCalledOnce())
  await h.stop(1)
  await h.stop(2, 'other')
  h.registering.resolve()
  expect(await response).toBe(200)
  expect(h.resolveWorkspace).toHaveBeenCalledOnce()
  expect(h.deliver).not.toHaveBeenCalled()
  await h.stop()
  h.workspace.resolve(undefined)
  await h.execution.promise
  expect(h.create).not.toHaveBeenCalled()
  expect(h.deliver).toHaveBeenCalledExactlyOnceWith(request, expect.objectContaining({ stopReason: 'aborted' }))
})
