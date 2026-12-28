import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { DualPluginGateway, handleMcpMessage, LocalDecider, registerDshTools } from '../../dual-plugins/src/index.ts'
import { createSourceAudit } from '../src/task-source-audit.ts'
import { SourceOperations } from '../src/task-source-operations.ts'
import { taskSources } from '../src/task-sources.ts'
import { handleTaskSources } from '../src/task-source-routes.ts'
import { registerSourceTools, sourceManifest } from '../src/task-source-tools.ts'
import type { ApiRequest } from '../src/http-runtime.ts'
import type { TaskSourceCredentials } from '../src/task-source-profiles.ts'
import type { CredentialRecord } from '@deepseek-ai/dsh-credentials'

const fetch = vi.hoisted(() => vi.fn())
vi.mock('undici', async original => ({ ...await original<typeof import('undici')>(), fetch }))
const owner = { realm: 'demo', userId: 'local', roles: ['operator'], projectId: 'shop' }
const caller = { ...owner, sessionRef: 'session-1', channel: 'acp' as const }
const session = { sessionId: caller.sessionRef, channel: caller.channel }
const change = { action: 'scale', input: { name: 'orders', replicas: '3' }, query: '把测试集群的 orders 扩容到 3 个副本' }
const cluster = {
  provider: 'k8s', label: '测试集群',
  values: { baseUrl: 'https://cluster.example.test', token: 'never-forward-me', namespace: 'test', maxReplicas: '4' },
  permissions: { actions: ['scale'], reads: ['deployments'], roles: ['operator'] },
}
const cleanup: Array<() => void> = []
afterEach(() => {
  cleanup.splice(0).forEach(close => close())
  fetch.mockReset()
  vi.restoreAllMocks()
})

async function fixture() {
  const operations = new SourceOperations(createSourceAudit(':memory:'))
  const gateway = new DualPluginGateway({ decider: new LocalDecider({ askHigh: false }) })
  let record: CredentialRecord | undefined
  const credentials: TaskSourceCredentials = {
    async readRecord() { return record },
    async modifyRecord(_key, fn) {
      const next = await fn(record)
      if (next) record = structuredClone(next)
      return record
    },
  }
  const off = registerSourceTools(gateway, operations, owner, () => credentials, profiles => taskSources({}, () => undefined, profiles, false, owner.roles))
  cleanup.push(() => { off(); operations.close() })
  async function api(path: string, input?: object, identity = owner) {
    let status = 0, body = ''
    const url = '/lumo/api/task-sources/' + path
    const host = '127.0.0.1:3080'
    const req = Object.assign(Readable.from([JSON.stringify(input ?? {})]), {
      method: input ? 'POST' : 'GET', headers: { host, origin: 'http://' + host, 'content-type': 'application/json' },
      url, socket: { remoteAddress: '127.0.0.1' },
    })
    const res = Object.assign(new EventEmitter(), { writeHead(code: number) { status = code }, end(data: string) { body = data } })
    const ctx = { req, res, pathname: url, identity, config: { ...owner, deploymentMode: 'local' } } as unknown as ApiRequest
    await handleTaskSources(ctx, (profiles, editable, roles) => taskSources({}, () => undefined, profiles, editable, roles), credentials, operations)
    return { status, body: JSON.parse(body) }
  }
  const { body: { id } } = await api('profiles', cluster)
  expect(id).toMatch(/^instance-/u)
  const pending = async (channel = 'acp', sessionId = caller.sessionRef) =>
    (await api('chat/pending', { sessionIds: [sessionId], channel })).body.previews
  async function approval(channel = 'acp') {
    await vi.waitFor(async () => expect(await pending(channel)).toHaveLength(1), { interval: 5 })
    const [{ confirmationId, phrase }] = await pending(channel)
    return { confirmationId, phrase, ...session, channel, decision: 'approve' }
  }
  const audit = () => operations.audit.list(owner)
  return { id, operations, gateway, api, approval, pending, audit }
}

it('exposes a safe MCP catalog and pauses the real gateway until the exact chat confirmation, then audits one mutation', async () => {
  const { id, gateway, pending, api, approval, audit } = await fixture()
  const mcp = (name: string, args: object) => handleMcpMessage(gateway, caller, { id: 1, method: 'tools/call', params: { name, arguments: args } })
  const list = await mcp('task_source_list', {})
  expect(JSON.stringify(list)).toContain('测试集群')
  expect(JSON.stringify(list)).not.toMatch(/never-forward-me|cluster\.example|operator|phrase/u)
  const result = mcp('task_source_request', change)
  const confirm = await approval()
  expect(fetch).not.toHaveBeenCalled()
  expect((await pending())[0]).toMatchObject({ ...session, action: 'scale', input: change.input, labels: { name: 'Deployment 名称' } })
  expect(await pending('platform')).toEqual([])
  expect(await pending('acp', 'another')).toEqual([])
  expect((await api('chat/answer', { ...confirm, sessionId: 'other' })).status).toBe(409)
  expect((await api('chat/answer', confirm, { ...owner, projectId: 'other' })).status).toBe(409)
  expect((await api(id + '/execute', { confirmationId: confirm.confirmationId, phrase: confirm.phrase })).status).toBe(409)
  fetch.mockResolvedValueOnce(Response.json({ ignored: 'external-secret' }))
  const attempted = await Promise.all([api('chat/answer', confirm), api('chat/answer', confirm)])
  expect(attempted.map(x => x.status).sort()).toEqual([200, 409])
  const response = JSON.stringify(await result)
  expect(response).toContain('已提交')
  expect(response).not.toMatch(/external-secret|phrase|confirmationId|never-forward-me/u)
  expect(fetch).toHaveBeenCalledOnce()
  expect(fetch.mock.calls[0]![0]).toBe('https://cluster.example.test/apis/apps/v1/namespaces/test/deployments/orders/scale')
  expect(await pending()).toEqual([])
  const records = audit()
  const receipt = records.find(e => e.operation === 'execute' && e.status === 'succeeded')!
  expect(receipt).toMatchObject({ channel: 'chat', sessionId: session.sessionId, instance: id, provider: 'k8s', action: 'scale', resource: 'orders' })
  expect(records.filter(e => e.requestId === receipt.requestId).map(e => e.status)).toEqual(expect.arrayContaining(['succeeded', 'requested', 'pending']))
  const history = JSON.stringify((await api('audit')).body)
  expect(history).not.toContain(confirm.phrase)
  expect(history).not.toContain(confirm.confirmationId)
  expect(history).not.toMatch(/never-forward-me|external-secret|cluster\.example|扩容到/u)
})

it('native DSH tool calls use the same approval mechanism and a rejection completes the tool without mutation', async () => {
  const { gateway, approval, api, audit } = await fixture()
  type Definition = Parameters<Parameters<typeof registerDshTools>[0]['register']>[0]
  const tools: Definition[] = []
  const off = registerDshTools({ register(tool) { tools.push(tool); return () => {} } }, gateway, sourceManifest.tools, () => caller)
  expect(tools.map(t => t.name)).toContain('task_source_read')
  const tool = tools.find(t => t.name === 'task_source_request')!
  const result = tool.execute(change, {} as never)
  const { confirmationId } = await approval('platform')
  const rejection = await api('chat/answer', { ...session, channel: 'platform', confirmationId, decision: 'reject' })
  expect(rejection.status).toBe(200)
  await expect(result).rejects.toThrow(/拒绝/u)
  expect(audit()).toContainEqual(expect.objectContaining({ code: 'rejected', status: 'denied' }))
  const isolated = await gateway.invoke('task_source_audit', {}, caller)
  expect(isolated).toMatchObject({ ok: true, value: { entries: [] } })
  const native = await gateway.invoke('task_source_audit', {}, { ...caller, channel: 'platform' })
  expect(JSON.stringify(native)).toContain('rejected')
  expect(fetch).not.toHaveBeenCalled()
  off()
})

it('keeps context per session, prompts on ambiguous targets and audits successful reads and failures', async () => {
  const { gateway, api, audit, id } = await fixture()
  await api('profiles', { ...cluster, label: '正式集群', values: { ...cluster.values, namespace: 'prod' } })
  const read = (query: string, sessionRef = caller.sessionRef) => gateway.invoke('task_source_read', { query }, { ...caller, sessionRef })
  expect((await read('查看 Kubernetes Deployment')).ok).toBe(false)
  fetch.mockResolvedValueOnce(Response.json({ items: [] })).mockResolvedValueOnce(Response.json({ items: [] }))
  expect(await read('看看测试集群 Deployment')).toMatchObject({ ok: true, value: { instance: id, capability: 'deployments' } })
  expect(await read('再查下 Deployment')).toMatchObject({ ok: true, value: { instance: id } })
  expect((await read('再查下 Deployment', 'other')).ok).toBe(false)
  fetch.mockRejectedValueOnce(new Error('external-secret'))
  expect(JSON.stringify(await read('看看测试集群 Deployment'))).not.toContain('external-secret')
  expect(audit().filter(e => e.operation === 'read').map(e => e.status)).toEqual(expect.arrayContaining(['denied', 'succeeded', 'failed']))
  const result = await gateway.invoke('task_source_audit', {}, caller)
  expect(JSON.stringify(result)).toContain('deployments')
  expect(JSON.stringify(result)).not.toContain('other')
})

it('logs invalid gateway calls, missing authority and unsafe arguments before any proposal', async () => {
  const { gateway, audit, pending } = await fixture()
  const invoke = (args: object) => gateway.invoke('task_source_request', args, caller)
  expect((await invoke({ ...change, phrase: 'forged' })).ok).toBe(false)
  expect((await invoke({ ...change, input: { ...change.input, replicas: '5' } })).ok).toBe(false)
  expect((await invoke({ ...change, query: '不要扩容' })).ok).toBe(false)
  expect((await gateway.invoke('task_source_list', {}, { ...caller, userId: 'intruder' })).ok).toBe(false)
  expect(audit().filter(e => e.status === 'denied')).toHaveLength(4)
  expect(await pending()).toEqual([])
  expect(fetch).not.toHaveBeenCalled()
})

it.each(['cancel', 'expired', 'reconfigure', 'role', 'tamper', 'wrong', 'uncertain'])('settles %s with a terminal audit event', async mode => {
  const { gateway, api, audit, approval, pending, id } = await fixture()
  const controller = new AbortController()
  const result = gateway.invoke('task_source_request', change, caller, controller.signal)
  const confirm = await approval()
  if (mode === 'cancel') controller.abort()
  if (mode === 'expired') {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 130_000)
    await api('chat/answer', confirm)
    now.mockRestore()
  }
  if (mode === 'reconfigure') await api('profiles', { ...cluster, id, values: { ...cluster.values, namespace: 'new' } })
  if (mode === 'role') expect((await api('chat/answer', confirm, { ...owner, roles: [] })).status).toBe(403)
  if (mode === 'tamper') expect((await api('chat/answer', { ...confirm, input: { replicas: '2' } })).status).toBe(400)
  if (mode === 'wrong') expect((await api('chat/answer', { ...confirm, phrase: 'no' })).status).toBe(403)
  if (mode === 'uncertain') {
    fetch.mockRejectedValueOnce(new Error('internal body'))
    expect((await api('chat/answer', confirm)).status).toBe(502)
  }
  expect((await result).ok).toBe(false)
  expect(await pending()).toEqual([])
  expect(fetch).toHaveBeenCalledTimes(mode === 'uncertain' ? 1 : 0)
  expect(audit().some(e => e.channel === 'chat' && e.sessionId === session.sessionId &&
    ['unknown', 'expired', 'denied', 'cancelled'].includes(e.status))).toBe(true)
})

it('refuses external reads and writes when durable audit cannot record the request', async () => {
  const { operations, gateway, api, approval, id } = await fixture()
  const result = gateway.invoke('task_source_request', change, caller)
  const confirm = await approval()
  operations.audit.close()
  expect((await api('chat/answer', confirm)).status).toBe(503)
  expect((await result).ok).toBe(false)
  expect((await gateway.invoke('task_source_read', { capability: 'deployments' }, caller)).ok).toBe(false)
  expect((await api(id + '/read', { capability: 'deployments' })).status).toBe(503)
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  { provider: 'zentao', values: { executionId: '9' }, query: '在禅道创建任务', action: 'create-task',
    input: { name: '工单内容不能出现在审计中' }, path: '/tasks', response: { status: 'success', id: 20 } },
  { provider: 'gitlab', values: { project: 'team/orders', triggerRefs: 'main' }, query: '触发 GitLab 的 main 流水线', action: 'trigger',
    input: { ref: 'main' }, path: '/projects/team%2Forders/pipeline', response: { id: 32 } },
  { provider: 'zadig', values: { project: 'team', rollbackWorkflow: 'rollback', environment: 'staging' }, query: '在 Zadig 回滚到 v1.2', action: 'rollback',
    input: { version: 'v1.2' }, path: '/workflows/custom/task', response: { task_id: 44 } },
  { provider: 'docker', values: {}, query: '重启 Docker 容器 orders', action: 'restart',
    input: { name: 'orders' }, path: '/containers/orders/restart', response: null },
])('routes a $provider chat request to the configured endpoint only after human approval', async example => {
  const { gateway, api, approval, audit } = await fixture()
  const { provider, values, action, query, input, response, path } = example
  const baseUrl = 'https://company.example.test/' + provider
  const { body: { id } } = await api('profiles', {
    provider, label: '公司-' + provider, values: { token: 'unshared', baseUrl, apiPath: '/proxy', ...values },
    permissions: { reads: [], actions: [action], roles: [] },
  })
  expect(id).toMatch(/^instance-/u)
  const request = gateway.invoke('task_source_request', { action, query, input }, caller)
  const confirm = await approval()
  expect(fetch).not.toHaveBeenCalled()
  fetch.mockResolvedValueOnce(response ? Response.json(response) : new Response(null, { status: 204 }))
  expect((await api('chat/answer', confirm)).status).toBe(200)
  expect(await request).toMatchObject({ ok: true, value: { instance: id, provider, action } })
  expect(fetch.mock.calls[0]![0]).toBe(baseUrl + '/proxy' + path)
  expect(audit()[0]).toMatchObject({ status: 'succeeded', action, provider, instance: id })
  expect(JSON.stringify(audit())).not.toMatch(/工单内容|unshared|company\.example/u)
})
