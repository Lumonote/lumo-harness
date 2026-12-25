import { describe, expect, it } from 'vitest'
import { trustedWrite } from '../src/write-origin.ts'

const request = (extra = {}, method = 'POST') => ({ method, headers: { host: 'localhost:8080', origin: 'http://localhost:8080', 'content-type': 'application/json', ...extra } })
const route = '/lumo/api/agent-presets'
describe('BFF write policy', () => {
  it.each(['POST', 'DELETE', 'PUT', 'PATCH'])('rejects untrusted %s before proxy rewriting', method => {
    for (const extra of [{ origin: 'null' }, { origin: undefined }, { origin: 'http://localhost' }, { origin: 'https://localhost:8080' },
      { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { 'content-type': 'text/plain' },
      { 'content-type': 'application/jsonx' }, { 'content-type': undefined, 'transfer-encoding': 'chunked' }]) {
      expect(trustedWrite(request(extra, method), route)).toBe(false)
    }
    expect(trustedWrite(request({ 'content-type': 'application/json; charset=utf-8' }, method), route)).toBe(true)
  })
  it('pins the configured public origin and rejects forwarded header overrides', () => {
    expect(trustedWrite(request({ origin: 'https://team.example' }), route, 'https://team.example/')).toBe(true)
    expect(trustedWrite(request({ 'x-forwarded-host': 'localhost:8080' }), route, 'https://team.example')).toBe(false)
    expect(trustedWrite(request({ origin: 'null', 'x-lumo-auth-request': '1' }), '/auth/logout')).toBe(false)
    expect(trustedWrite(request({ origin: undefined, 'x-lumo-auth-request': '1' }), '/auth/logout')).toBe(true)
  })
  it('limits binary bodies to file routes with upload metadata', () => {
    const upload = request({ 'content-type': 'text/plain', 'x-lumo-file-name': 'test.txt' })
    expect(trustedWrite(upload, '/lumo/api/tasks/t/runs/r/artifacts')).toBe(true)
    expect(trustedWrite(upload, route)).toBe(false)
    expect(trustedWrite(request({ 'content-type': 'application/octet-stream', 'x-lumo-editor-identity': 'user' }, 'PUT'), '/lumo/api/knowledge/library/files/doc/editor')).toBe(true)
    expect(trustedWrite(request({ origin: undefined }, 'GET'), route)).toBe(true)
  })
})
