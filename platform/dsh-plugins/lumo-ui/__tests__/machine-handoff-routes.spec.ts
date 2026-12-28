import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { handleOrganizationRoutes } from '../src/organization-routes.ts'
import { type ApiRequest, readBody } from '../src/http-runtime.ts'
import { DeviceActionsClient } from '../src/device-actions.ts'
import { handleEnvironmentRoute } from '../src/environment-api.ts'
import { ownerRequest } from '../src/local-owner.ts'

afterEach(() => vi.unstubAllGlobals())

const host = '127.0.0.1:3080'
const clusterPath = '/lumo/api/desktop-handoffs'
const localPath = '/lumo/api/environment/device/handoffs'
function context(pathname: string, raw = '{}', mode = 'cluster', method = 'POST') {
  const req = Object.assign(Readable.from([Buffer.from(raw)]), {
    headers: { host, origin: 'http://' + host, 'content-type': 'application/json', 'x-lumo-user': 'forged' },
    url: pathname, method, socket: { remoteAddress: '127.0.0.1' },
  })
  const res = { writeHead: vi.fn(), end: vi.fn() }
  const ctx = { pathname, req, res, identity: { userId: 'amy', realm: 'corp', roles: ['member'] },
    config: { deploymentMode: mode, userId: 'amy', realm: 'corp', clusterStatus: 'ready', timeoutMs: 3000, governanceUrl: 'https://gov.test', controlPlaneToken: 't' },
  } as unknown as ApiRequest
  return { ctx, status: () => res.writeHead.mock.calls[0]?.[0] }
}

it('uses only the authenticated cluster identity, bounded original body and fixed endpoint', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ devices: [] }))
  vi.stubGlobal('fetch', fetch)
  const command = '{"action":"list","node_id":"mine"}'
  const { ctx, status } = context(clusterPath, command)
  expect(await handleOrganizationRoutes(ctx)).toBe(true)
  expect(status()).toBe(200)
  expect(fetch).toHaveBeenCalledWith('https://gov.test/v1/desktop-handoffs', expect.objectContaining({
    method: 'POST', body: command, redirect: 'error',
    headers: expect.objectContaining({ 'X-Lumo-User': 'amy', 'X-Lumo-Realm': 'corp', Authorization: 'Bearer t' }),
  }))
  for (const [body, mode, method, code] of [['{}', 'local', 'POST', 403], ['{}', 'cluster', 'GET', 405], ['a'.repeat(131073), 'cluster', 'POST', 413]] as const) {
    const blocked = context(clusterPath, body, mode, method)
    await handleOrganizationRoutes(blocked.ctx)
    expect(blocked.status()).toBe(code)
  }
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('keeps the native path local to the desktop owner and accepts a reviewed message over 16 KiB', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ self: { node_id: 'a' } }))
  const client = new DeviceActionsClient({ url: 'http://127.0.0.1:3198', token: 'local' }, undefined, fetch)
  const body = JSON.stringify({ action: 'send', expected_node_id: 'a', messages: [{ role: 'user', text: '中'.repeat(7000) }] })
  const { ctx, status } = context(localPath, body, 'local')
  expect(ownerRequest(ctx)).toBe(true)
  expect(ownerRequest({ ...ctx, identity: { ...ctx.identity, userId: 'other' } })).toBe(false)
  expect(await handleEnvironmentRoute(ctx.req, ctx.res, ctx.pathname, { client, readBody })).toBe(true)
  expect(status()).toBe(200)
  expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:3198/v1/environment/device/handoffs', expect.objectContaining({ method: 'POST', body, redirect: 'error' }))
  for (const [raw, code] of [['{"action":"list","node_id":"other"}', 400], ['a'.repeat(131073), 413]] as const) {
    const blocked = context(localPath, raw, 'local')
    await handleEnvironmentRoute(blocked.ctx.req, blocked.ctx.res, localPath, { client, readBody })
    expect(blocked.status()).toBe(code)
  }
  expect(fetch).toHaveBeenCalledTimes(1)
})
