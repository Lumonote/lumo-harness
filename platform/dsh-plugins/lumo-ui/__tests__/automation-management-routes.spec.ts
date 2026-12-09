import { describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { handleAutomationManagementRoute } from '../src/automation-management-routes.ts'
const identity = { realm: 'r', userId: 'u', projectId: 'p', roles: ['member'] }
async function fixture({ method = 'GET', path = '/lumo/api/automation-bindings', body = '', actor = identity, headers = {} }: { method?: string; path?: string; body?: string; actor?: typeof identity; headers?: Record<string, string> } = {}) {
  const service = { realm: 'r', userId: 'u', projectId: 'p', list: vi.fn(async () => ({ items: [] })), get: vi.fn(async id => ({ id })), manage: vi.fn(async (id, value) => ({ id, value })) }
  const request = Object.assign(Readable.from([body]), { method, url: path, headers: { 'content-type': 'application/json', ...headers } }) as IncomingMessage
  let status = 0, response = ''
  const matched = await handleAutomationManagementRoute(request, { writeHead(value: number) { status = value }, end(value: string) { response = value } } as ServerResponse, actor, service)
  return { status, response, service, matched }
}
describe('authenticated automation browser boundary', () => {
  it('requires the exact owner and project even for reads', async () => {
    for (const actor of [{ ...identity, realm: 'other' }, { ...identity, userId: 'other' }, { ...identity, projectId: 'other' }]) { const result = await fixture({ actor }); expect(result.status).toBe(403); expect(result.service.list).not.toHaveBeenCalled() }
    expect((await fixture()).status).toBe(200)
  })
  it('passes explicit versioned actions through without a browser-selected endpoint or credential', async () => {
    const body = { action: 'reconcile', version: 'v', reason: 'reviewed', eventId: 'e' }
    const result = await fixture({ method: 'POST', path: '/lumo/api/automation-bindings/b%2Fnext', body: JSON.stringify(body) })
    expect(result.service.manage).toHaveBeenCalledWith('b/next', body); expect(result.status).toBe(200)
  })
  it('rejects cross-site, non-JSON, oversized and malformed changes', async () => {
    for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { 'content-type': 'text/plain' }]) { const result = await fixture({ method: 'POST', path: '/lumo/api/automation-bindings/b', body: '{}', headers }); expect(result.status).toBe(403); expect(result.service.manage).not.toHaveBeenCalled() }
    expect((await fixture({ method: 'POST', path: '/lumo/api/automation-bindings/b', body: 'x'.repeat(16001) })).status).toBe(413)
    expect((await fixture({ method: 'POST', path: '/lumo/api/automation-bindings/b', body: '{' })).status).toBe(409)
  })
})
