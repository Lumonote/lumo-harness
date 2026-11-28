import type { IncomingMessage, ServerResponse } from 'node:http'
import { expect, it, vi } from 'vitest'
import { connectedServerRoute } from '../src/connected-server-api.ts'
import type { ConnectedRunners } from '../src/connected-runners.ts'
import type { ConnectedServers } from '../src/connected-servers.ts'
import type { ConnectedProjects } from '../src/connected-projects.ts'

const identity = { realm: 'local', userId: 'alice', roles: ['member'] }, connectionId = 'a'.repeat(64)
const base = `/lumo/api/connected-servers/${connectionId}/runner/executions`
function fixture() {
  const execution = vi.fn(async () => ({ executions: [], identity })), answer = vi.fn(async () => ({ ok: true }))
  const body = { taskId: 'task', runId: 'run', askId: 'run:dual-ask', value: 'approve_once' }
  const readJson = vi.fn(async () => body)
  const deps = { servers: {} as ConnectedServers, projects: {} as ConnectedProjects, runners: { execution, answer } as unknown as ConnectedRunners, readJson, readBody: vi.fn(async () => Buffer.alloc(0)) }
  const call = async (url: string, method: string, headers: Record<string, string> = {}) => {
    let status = 0, response: unknown
    const res = { writeHead(code: number) { status = code }, end(value: string) { response = JSON.parse(value) } } as unknown as ServerResponse
    expect(await connectedServerRoute({ url, method, headers } as IncomingMessage, res, identity, deps)).toBe(true)
    return { status, body: response }
  }
  return { body, execution, answer, readJson, call }
}

it('maps task/run polling and native or shared answers through the verified local principal', async () => {
  const f = fixture()
  expect(await f.call(`${base}?task_id=task&run_id=run`, 'GET')).toEqual({ status: 200, body: { executions: [], identity } })
  expect(f.execution).toHaveBeenCalledExactlyOnceWith(identity, connectionId, 'task', 'run')
  expect(await f.call(`${base}/answer`, 'POST', { 'x-lumo-connection-request': '1' })).toEqual({ status: 200, body: { ok: true } })
  expect(f.answer).toHaveBeenCalledExactlyOnceWith(identity, connectionId, f.body)
})

it('rejects cross-origin task polling and approval mutations without the same-origin marker', async () => {
  const f = fixture()
  expect((await f.call(base, 'GET', { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
  expect((await f.call(`${base}/answer`, 'POST')).status).toBe(403)
  expect(f.execution).not.toHaveBeenCalled(); expect(f.answer).not.toHaveBeenCalled(); expect(f.readJson).not.toHaveBeenCalled()
})

it('does not expose execution data when the runner rejects current authority', async () => {
  const f = fixture(); f.execution.mockRejectedValue(new Error('private runtime details'))
  expect(await f.call(`${base}?task_id=task&run_id=run`, 'GET')).toEqual({ status: 502, body: { error: '服务器协作请求失败，请检查连接和项目状态' } })
})
