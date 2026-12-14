import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { afterEach, expect, it, vi } from 'vitest'
import { RemoteSubagentProvider, type RemoteConfig } from '../src/provider.ts'

const ctx = new Context()
const parent = { id: 'parent', options: { provider: 'mock', model: 'mock', subagentDepth: 1 },
  session: { header: { id: 'parent', delegationDepth: 1 }, events: [] }, ctx } as unknown as Agent
const providers: RemoteSubagentProvider[] = []
afterEach(async () => { for (const provider of providers.splice(0)) await provider.close(); vi.unstubAllGlobals() })

async function start(stop: () => Response, jobControl?: RemoteConfig['jobControl']) {
  const cancellations: unknown[] = []
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname
    if (path === '/v1/placements') return Response.json({ node_id: 'N1', attempt: 7 }, { status: 201 })
    if (path === '/subagent/start') return Response.json({ ok: true })
    if (path === '/subagent/stop') return stop()
    if (path.endsWith('/cancel')) {
      cancellations.push(JSON.parse(String(init?.body)))
      if (cancellations.length === 1) return new Response(null, { status: 503 })
      return Response.json({ state: 'CANCELLING' })
    }
    return Response.json({ state: 'RUNNING' })
  })
  vi.stubGlobal('fetch', fetch)
  const provider = new RemoteSubagentProvider({ schedulerUrl: 'http://scheduler.invalid', realm: 'dev',
    nodeUrls: { N1: 'http://host.invalid' }, hostTokens: { N1: 'token' }, callbackPort: 8092, jobControl }, new Map(), 'remote')
  providers.push(provider)
  const run = await provider.start({ label: 'child', prompt: [{ type: 'text', text: 'work' }], parent,
    signal: new AbortController().signal, cwd: '/tmp' })
  return { run, cancellations }
}

it.each(['network', 'timeout'])('merges concurrent disposal and retries the original assignment after %s failure', async cause => {
  const stop = vi.fn(() => { throw cause === 'timeout' ? new DOMException('late', 'TimeoutError') : new Error('offline') })
  const { run, cancellations } = await start(stop)
  const one = run.dispose(), two = run.dispose()
  expect(one).toBe(two)
  await expect(one).rejects.toMatchObject({ code: 'PLACEMENT_CANCEL_FAILED' })
  await run.dispose()
  await run.dispose()
  expect(stop).toHaveBeenCalledTimes(2)
  expect(cancellations).toEqual(Array(2).fill({ attempt: 7, node_id: 'N1' }))
})

it('does not fall back when the host denies a stop even with a conflicting body code', async () => {
  const { run, cancellations } = await start(() => Response.json({ ok: false, code: 'unavailable' }, { status: 403 }))
  await expect(run.dispose()).rejects.toMatchObject({ code: 'forbidden' })
  expect(cancellations).toEqual([])
})

it('keeps one control command identity on retry and respects a denial', async () => {
  const dispatch = vi.fn().mockRejectedValueOnce(new Error('commit unknown')).mockResolvedValue({ allowed: false, reason: 'not-authorized' })
  const stop = vi.fn()
  const { run, cancellations } = await start(stop, { dispatch } as unknown as RemoteConfig['jobControl'])
  await expect(run.dispose()).rejects.toThrow('commit unknown')
  await expect(run.dispose()).rejects.toMatchObject({ code: 'CONTROL_DENIED' })
  expect(dispatch.mock.calls[1][0]).toEqual(dispatch.mock.calls[0][0])
  expect(stop).not.toHaveBeenCalled()
  expect(cancellations).toEqual([])
})
