import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { api, type Config } from '../src/index.ts'
import type { AuthenticatedKnowledgeQuery } from '../../../shared/seam-contracts/knowledge.ts'
const config: Config = {
 schedulerUrl: '', projectsUrl: 'http://projects.test', flowsUrl: '', connectorUrl: '', governanceUrl: 'http://governance.test', registryUrl: '', realm: 'realm-a', userId: 'alice', roles: ['realm_admin'], projectId: '', deptId: '', controlPlaneToken: 'service-token', identityAssertionSecret: '', timeoutMs: 5000,
 deploymentMode: 'cluster', storageBackend: 'postgres', middleware: [], clusterStatus: 'ready', plugins: [], sessionControlUrl: '', desktopHandoffFile: '', skillhubCatalogFile: '', skillhubInstallFile: '', skillhubRoot: '', skillhubCommand: '', skillhubApiBase: '', skillhubSnapshotFile: '',
}
async function invoke(method: string, url: string, body?: unknown, settings = config, knowledge?: AuthenticatedKnowledgeQuery) {
 const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url, headers: { 'x-lumo-realm': 'forged', 'x-lumo-user': 'forged', 'x-lumo-roles': 'platform_admin' } })
 const result = { status: 0, body: undefined as unknown }
 await api(settings, undefined, undefined, undefined, undefined, req as never, { setHeader() {}, writeHead(status: number) { result.status = status }, end(chunk?: string) { result.body = chunk === undefined ? undefined : JSON.parse(chunk) } } as never, undefined, undefined, undefined, undefined, undefined, undefined, knowledge)
 return result
}
afterEach(() => vi.unstubAllGlobals())
it('forwards only scoped task questions and preserves a stale answer conflict', async () => {
 const fetch = vi.fn().mockResolvedValueOnce(Response.json({items:[],next_cursor:''}))
   .mockResolvedValueOnce(Response.json({items:[]}))
   .mockResolvedValueOnce(Response.json({error:'changed'}, {status:409}))
 vi.stubGlobal('fetch',fetch)
 const inbox='/lumo/api/workforce/questions', task='/lumo/api/tasks/job-1/questions'
 expect((await invoke('GET',inbox+'?cursor=a_B-1')).status).toBe(200)
 expect(fetch.mock.calls[0]).toMatchObject(['http://governance.test/v1/workforce/questions?cursor=a_B-1',
   {headers:{'X-Lumo-Realm':'realm-a','X-Lumo-User':'alice'}}])
 await invoke('GET',task)
 expect(fetch.mock.calls[1]![0]).toBe('http://governance.test/v1/tasks/job-1/questions')
 const body={realm:'realm-a',user:'alice',action:'answer',id:'41005481-48bc-4934-a579-7ee8d6ec0001',operation_id:'41005481-48bc-4934-a579-7ee8d6ec0002',run_id:'job-1:attempt:2',attempt:2,expected_revision:1,text:'先核对金额'}
 expect(await invoke('POST',task,body)).toEqual({status:409,body:{error:'changed'}})
 expect(fetch.mock.calls[2]![1]).toMatchObject({method:'POST',body:JSON.stringify(body),headers:{'X-Lumo-User':'alice'}})
 expect((await invoke('POST',task,{...body,user:'bob'})).status).toBe(403)
 expect((await invoke('POST',task,{...body,action:'approve'})).status).toBe(400)
 expect((await invoke('POST',task,{...body,action:'poll'})).status).toBe(400)
 expect((await invoke('POST',task,{...body,action:'claim',question_token:'worker-only'})).status).toBe(400)
 expect((await invoke('GET',inbox+'?realm=other')).status).toBe(400)
 expect((await invoke('GET',inbox+'?cursor=a&cursor=b')).status).toBe(400)
 expect((await invoke('GET',task.replace('job-1','bad%2Fid'))).status).toBe(400)
 expect((await invoke('POST',task+'?cursor=a',body)).status).toBe(400)
 expect((await invoke('POST',inbox,body)).status).toBe(405)
 expect((await invoke('DELETE',task)).status).toBe(405)
 expect(fetch).toHaveBeenCalledTimes(3)
})
it('routes human revocation only to the user-scoped task endpoint', async () => {
 const fetch = vi.fn().mockResolvedValue(Response.json({status:'cancelled'}))
 vi.stubGlobal('fetch',fetch)
 const body={realm:'realm-a',user:'alice',action:'revoke',id:'41005481-48bc-4934-a579-7ee8d6ec0001',
   operation_id:'41005481-48bc-4934-a579-7ee8d6ec0002',run_id:'job-1:attempt:2',attempt:2,expected_revision:3}
 expect((await invoke('POST','/lumo/api/tasks/job-1/questions',body)).status).toBe(200)
 expect(fetch.mock.calls[0]).toMatchObject(['http://governance.test/v1/tasks/job-1/questions',
   {method:'POST',body:JSON.stringify(body),headers:{'X-Lumo-User':'alice'}}])
})
it('routes schedule failures to the flows inbox with trusted identity and bounded filters', async () => {
 const fetch = vi.fn().mockResolvedValue(Response.json({items:[],next_cursor:''})); vi.stubGlobal('fetch',fetch)
 const settings = {...config,flowsUrl:'http://flows.test'}
 expect((await invoke('GET','/lumo/api/workforce/automation-inbox?cursor=schedule-a',undefined,settings)).status).toBe(200)
 expect(fetch.mock.calls[0]).toMatchObject(['http://flows.test/v1/workforce/automation-inbox?cursor=schedule-a',{headers:{'X-Lumo-Realm':'realm-a','X-Lumo-User':'alice'}}])
 expect((await invoke('GET','/lumo/api/workforce/automation-inbox?realm=other',undefined,settings)).status).toBe(400)
 expect((await invoke('GET','/lumo/api/workforce/automation-inbox?cursor=a&cursor=b',undefined,settings)).status).toBe(400)
 expect((await invoke('POST','/lumo/api/workforce/automation-inbox',{},settings)).status).toBe(405)
 expect(fetch).toHaveBeenCalledOnce()
})
it('reads only the current realm identity provider through the authenticated admin route', async () => {
 const provider = { enabled: true, realm: 'realm-a', issuer: 'https://identity.test', client_id: 'lumo', scim_enabled: true }
 const fetch = vi.fn().mockResolvedValue(Response.json(provider)); vi.stubGlobal('fetch', fetch)
 expect(await invoke('GET', '/lumo/api/identity-provider?realm=forged')).toEqual({ status: 200, body: provider })
 expect(fetch.mock.calls[0]).toMatchObject(['http://governance.test/v1/identity-provider', { headers: { 'X-Lumo-Realm': 'realm-a', 'X-Lumo-User': 'alice' } }])
})
it('rejects member and mutation requests for the identity provider before forwarding', async () => {
 const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
 expect((await invoke('GET', '/lumo/api/identity-provider', undefined, { ...config, roles: ['member'] })).status).toBe(403)
 expect((await invoke('PUT', '/lumo/api/identity-provider', { client_secret: 'never-forward' })).status).toBe(405)
 expect(fetch).not.toHaveBeenCalled()
})
it('searches current authorized memories through the real API and resolves evidence after ranking', async () => {
 const memory = { id: 'memory', realm: 'realm-a', project_id: 'project-a', space_id: 'space', task_id: 'task', run_id: 'run', title: '可复用事实', text: '已经审核的结果', state: 'published', revision: 2, source_sha256: 'a'.repeat(64) }
 const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ memories: [memory], next_cursor: '' }))).mockResolvedValueOnce(new Response(JSON.stringify({ memories: [memory] }))).mockResolvedValueOnce(new Response(JSON.stringify({ memories: [memory] }))).mockResolvedValueOnce(new Response(JSON.stringify({ memories: [memory] })))
 vi.stubGlobal('fetch', fetch)
 const rankMemories = vi.fn().mockResolvedValue([])
 const response = await invoke('GET', '/lumo/api/projects/project-a/memories/search?q=事实&task_id=task&limit=20', undefined, config, { query: vi.fn(), rankMemories })
 expect(response.status).toBe(200)
 expect(rankMemories).toHaveBeenCalledWith(expect.objectContaining({ realm: 'realm-a', userId: 'alice', roles: ['realm_admin'] }), expect.objectContaining({ projectId: 'project-a', text: '事实' }), expect.any(AbortSignal))
 for (const index of [1, 2, 3]) {
   expect(fetch.mock.calls[index]![0]).toBe('http://governance.test/v1/projects/project-a/memories/resolve')
   expect(fetch.mock.calls[index]![1]).toMatchObject({ method: 'POST', headers: { 'X-Lumo-Realm': 'realm-a', 'X-Lumo-User': 'alice' }, body: JSON.stringify({ candidates: [{ id: 'memory', revision: 2 }] }) })
 }
 expect(response.body).toMatchObject({ semantic_status: 'available', memories: [{ citation: { memory_id: 'memory', revision: 2, task_id: 'task', run_id: 'run' } }] })
 expect((await invoke('GET', '/lumo/api/projects/project-a/memories/search?q=事实&realm=forged')).status).toBe(400)
 expect(fetch).toHaveBeenCalledTimes(4)
})
it('proxies project template and generation routes with current trusted identity', async () => {
 const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response('{}'))); vi.stubGlobal('fetch',fetch)
 const settings = {...config,flowsUrl:'http://flows.test'}
 await invoke('GET','/lumo/api/projects/project-a/flow-templates?realm=forged',undefined,settings)
 expect(fetch.mock.calls[0]![0]).toBe('http://flows.test/v1/projects/project-a/flow-templates')
 for (const suffix of ['generate','from-template']) {
   const body={name:'Draft',instruction:'Review then write',model:'logical-model'}
   expect((await invoke('POST',`/lumo/api/projects/project-a/flows/${suffix}`,body,settings)).status).toBe(200)
   expect(fetch.mock.calls.at(-1)![1]).toMatchObject({method:'POST',body:JSON.stringify(body),headers:{'X-Lumo-User':'alice','X-Lumo-Realm':'realm-a'}})
 }
 expect((await invoke('GET','/lumo/api/projects/project-a/flows/generate',undefined,settings)).status).toBe(405)
 expect((await invoke('POST','/lumo/api/projects/bad%2Fid/flows/generate',{},settings)).status).toBe(400)
 expect(fetch).toHaveBeenCalledTimes(3)
})
it('routes connector recovery with exact trusted scope and only explicit recovery actions', async () => {
 const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response('{"items":[]}'))); vi.stubGlobal('fetch', fetch)
 const settings = { ...config, connectorUrl: 'http://connectors.test', projectId: 'project-a' }, id = 'a'.repeat(40)
 expect((await invoke('GET', '/lumo/api/connector-executions/unresolved?limit=25&cursor=next&realm=forged&session_id=forged', undefined, settings)).status).toBe(200)
 expect(fetch.mock.calls[0]![0]).toBe('http://connectors.test/executions?cursor=next&limit=25')
 expect(fetch.mock.calls[0]![1].headers).toMatchObject({ 'X-Lumo-Realm': 'realm-a', 'X-Lumo-User': 'alice', 'X-Lumo-Project': 'project-a' })
 await invoke('GET', `/lumo/api/connector-executions/${id}`, undefined, settings)
 await invoke('POST', `/lumo/api/connector-executions/${id}/query`, {}, settings)
 const body = { outcome: 'effect_confirmed', evidence: 'provider:audit', note: 'checked', resourceId: 'order-1' }
 await invoke('POST', `/lumo/api/connector-executions/${id}/investigate`, body, settings)
 expect(fetch.mock.calls[2]![0]).toBe(`http://connectors.test/executions/${id}/query`)
 expect(fetch.mock.calls[3]![1].body).toBe(JSON.stringify(body))
 expect((await invoke('POST', '/lumo/api/connector-executions/unresolved/query', {}, settings)).status).toBe(405)
 expect((await invoke('GET', `/lumo/api/connector-executions/${id}/investigate`, undefined, settings)).status).toBe(405)
 expect(fetch).toHaveBeenCalledTimes(4)
})
it('restricts global model administration and derives its singular admin claim from verified identity', async () => {
 const fetch = vi.fn().mockResolvedValue(new Response('[]')); vi.stubGlobal('fetch', fetch)
 const settings = { ...config, llmGatewayUrl: 'http://models.test', roles: ['platform_admin'] }
 for (const roles of [['viewer'], ['realm_admin'], ['admin']]) expect((await invoke('GET', '/lumo/api/model-operations/deployments', undefined, { ...settings, roles })).status).toBe(403)
 expect(fetch).not.toHaveBeenCalled()
 expect((await invoke('GET', '/lumo/api/model-operations/deployments?realm=forged', undefined, settings)).status).toBe(200)
 expect(fetch.mock.calls[0]![0]).toBe('http://models.test/v1/deployments')
 expect(fetch.mock.calls[0]![1].headers).toMatchObject({ Authorization: 'Bearer service-token', 'X-Lumo-User': 'alice', 'X-Lumo-Role': 'admin' })
 await invoke('PUT', '/lumo/api/model-operations/deployments/primary', { logicalModel: 'model', enabled: true }, settings)
 expect(fetch.mock.calls[1]![1].body).toBe('{"logicalModel":"model","enabled":true}')
 await invoke('GET', '/lumo/api/model-operations/metering/pending', undefined, settings)
 expect(fetch.mock.calls[2]![0]).toBe('http://models.test/v1/metering/pending')
 await invoke('POST', '/lumo/api/model-operations/metering/intent-1/reconcile', { usage: { state: 'known', inputTokens: 12, outputTokens: 3 }, evidence: 'provider invoice' }, settings)
 expect(fetch.mock.calls[3]![0]).toBe('http://models.test/v1/metering/intent-1/reconcile')
 expect((await invoke('POST', '/lumo/api/model-operations/deployments', {}, settings)).status).toBe(405)
 expect((await invoke('PUT', '/lumo/api/model-operations/deployments/bad%2Fid', {}, settings)).status).toBe(400)
 expect(fetch).toHaveBeenCalledTimes(4)
})
it('forwards supported model routing policies only and never echoes private deployment data on rejection', async () => {
 const fetch = vi.fn().mockImplementation(async () => new Response(null, { status: 204 }))
 vi.stubGlobal('fetch', fetch)
 const settings = { ...config, llmGatewayUrl: 'http://models.test', roles: ['platform_admin'] }
 const target = '/lumo/api/model-operations/deployments/primary'
 for (const routingPolicy of ['balanced', 'quality', 'price', 'latency', 'priority']) {
  const payload = { logicalModel: 'model', routingPolicy }
  expect((await invoke('PUT', target, payload, settings)).status).toBe(204)
  expect(fetch.mock.lastCall![1].body).toBe(JSON.stringify(payload))
 }
 for (const body of [{ RoutingPolicy: 'quality' }, { routingPolicy: 'priority', routingpolicy: 'price' },
  ...[null, 0, false, 'cost', 'unknown', ['quality']].map(routingPolicy => ({ routingPolicy }))]) {
  const result = await invoke('PUT', target, { ...body, apiKey: 'secret-fixture' }, settings)
  expect(result.status).toBe(400)
  expect(JSON.stringify(result.body)).not.toContain('secret-fixture')
 }
 expect(fetch).toHaveBeenCalledTimes(5)
})
it('routes trusted delivery preparation and exact review through the signed task identity', async () => {
 const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response('{"contract_digest":"digest"}'))); vi.stubGlobal('fetch', fetch)
 const base = '/lumo/api/tasks/task-1/runs/run-1/trusted-delivery'
 await invoke('PUT', `${base}/device-prepare`, { command_id: 'command', session_ref: 'session', execution_context: { engine: 'tool', context_digest: 'digest' } })
 expect(fetch.mock.calls[0]![0]).toBe('http://governance.test/v1/tasks/task-1/runs/run-1/trusted-delivery/device-prepare')
 expect(fetch.mock.calls[0]![1].headers).toMatchObject({ 'X-Lumo-Realm': 'realm-a', 'X-Lumo-User': 'alice' })
 await invoke('POST', `${base}/review`, { contract_digest: 'contract', manifest_digest: 'manifest', verdict: 'approve' })
 expect(fetch.mock.calls[1]![1].body).toBe('{"contract_digest":"contract","manifest_digest":"manifest","verdict":"approve"}')
 expect((await invoke('GET', base)).status).toBe(200)
 expect((await invoke('PUT', `${base}/review`, {})).status).toBe(405)
 expect((await invoke('GET', '/lumo/api/tasks/bad%2Fid/runs/run-1/trusted-delivery')).status).toBe(400)
 expect(fetch).toHaveBeenCalledTimes(3)
 await invoke('POST', `${base}/resolution`, { contract_digest: 'contract', manifest_digest: 'manifest', observations: [] })
 expect(fetch.mock.calls[3]![0]).toBe('http://governance.test/v1/tasks/task-1/runs/run-1/trusted-delivery/resolution')
})
it('routes persistent inbox reads with trusted identity and preserves stale revision conflicts', async () => {
 const fetch = vi.fn().mockResolvedValueOnce(new Response('{"items":[],"total":0,"unread":0}')).mockResolvedValueOnce(new Response('{"error":"inbox_changed"}', { status: 409 })); vi.stubGlobal('fetch', fetch)
 await invoke('GET', '/lumo/api/workforce/inbox?category=review&limit=20&cursor=next&user_id=forged&realm=other')
 expect(fetch.mock.calls[0]![0]).toBe('http://governance.test/v1/workforce/inbox?category=review&limit=20&cursor=next')
 expect(fetch.mock.calls[0]![1].headers).toMatchObject({ 'X-Lumo-Realm': 'realm-a', 'X-Lumo-User': 'alice' })
 expect(await invoke('PUT', '/lumo/api/workforce/inbox/t-1/read', { revision: 'revision-1' })).toEqual({ status: 409, body: { error: 'inbox_changed' } })
 expect(fetch.mock.calls[1]![1].body).toBe('{"revision":"revision-1"}')
 expect((await invoke('PUT', '/lumo/api/workforce/inbox/bad%2Fid/read', {})).status).toBe(400)
 expect((await invoke('POST', '/lumo/api/workforce/inbox/t-1/read', {})).status).toBe(405)
})
it('routes the project directory before dynamic project IDs with allowlisted filters', async () => {
 const fetch = vi.fn().mockResolvedValue(new Response('{"projects":[]}')); vi.stubGlobal('fetch', fetch)
 await invoke('GET', '/lumo/api/projects/directory?q=hello&q=second&status=active&role=owner&sort=name&limit=20&offset=5&realm=forged')
 expect(fetch.mock.calls[0]![0]).toBe('http://projects.test/v1/projects/directory?q=hello&q=second&status=active&role=owner&sort=name&limit=20&offset=5')
 expect(fetch.mock.calls[0]![1].headers).toMatchObject({ 'X-Lumo-Realm': 'realm-a', 'X-Lumo-User': 'alice' })
})
it('blocks nonadministrators and not-ready clusters before sensitive requests', async () => {
 const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
 for (const path of ['/security', '/sessions', '/security-events']) expect((await invoke('GET', `/lumo/api/users/bob${path}`, undefined, { ...config, roles: ['viewer'] })).status).toBe(403)
 expect((await invoke('DELETE', '/lumo/api/users/bob/sessions/s-1', { reason: 'lost' }, { ...config, clusterStatus: 'not_ready' })).status).toBe(403)
 expect(fetch).not.toHaveBeenCalled()
})
it('forwards session pagination and revocation reasons with trusted identity', async () => {
 const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response('{"revoked":1}'))); vi.stubGlobal('fetch', fetch)
 await invoke('GET', '/lumo/api/users/bob/sessions?limit=25&offset=50&realm=forged'); expect(fetch.mock.calls[0]![0]).toBe('http://governance.test/v1/users/bob/sessions?limit=25&offset=50')
 await invoke('DELETE', '/lumo/api/users/bob/sessions/session-1', { reason: '设备遗失' }); expect(fetch.mock.calls[1]![1]).toMatchObject({ method: 'DELETE', body: '{"reason":"设备遗失"}', headers: { 'X-Lumo-User': 'alice', 'content-type': 'application/json' } })
})
it('preserves progress CAS failure and excludes spoofed identity from workforce queries', async () => {
 const fetch = vi.fn().mockResolvedValueOnce(new Response('{"items":[]}')).mockResolvedValueOnce(new Response('{"error":"progress_changed"}', { status: 409 })); vi.stubGlobal('fetch', fetch)
 await invoke('GET', '/lumo/api/workforce/progress?scope=mine&cursor=abc&limit=50&user_id=forged&realm=other'); expect(fetch.mock.calls[0]![0]).toBe('http://governance.test/v1/workforce/progress?scope=mine&limit=50&cursor=abc')
 const body = { run_id: 'r-1', expected_revision: 3, status: 'blocked', percent: 20, summary: 'waiting', next_step: 'review', blocked_reason: 'need attachment' }
 expect(await invoke('PUT', '/lumo/api/tasks/t-1/progress', body)).toEqual({ status: 409, body: { error: 'progress_changed' } }); expect(fetch.mock.calls[1]![1].body).toBe(JSON.stringify(body))
})
it('rejects traversal and unsupported mutations', async () => {
 const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
 expect((await invoke('DELETE', '/lumo/api/users/bob/security')).status).toBe(405)
 expect((await invoke('GET', '/lumo/api/users/bob/sessions/invalid%2Fsession')).status).toBe(400)
 expect((await invoke('PUT', '/lumo/api/tasks/bad%2Ftask/progress', {})).status).toBe(400)
 expect((await invoke('POST', '/lumo/api/workforce/progress', {})).status).toBe(405)
 expect((await invoke('PATCH', '/lumo/api/projects/directory', {})).status).toBe(405); expect(fetch).not.toHaveBeenCalled()
})
it('forwards bounded workforce filters and duplicate values for server validation', async () => {
 const fetch = vi.fn().mockResolvedValue(new Response('{"items":[]}')); vi.stubGlobal('fetch', fetch)
 await invoke('GET', '/lumo/api/workforce/progress?q=Alice&q=Bob&risk=blocked&worker_kind=agent&project_id=p-1&scope=all&realm=forged')
 expect(fetch.mock.calls[0]![0]).toBe('http://governance.test/v1/workforce/progress?scope=all&q=Alice&q=Bob&risk=blocked&worker_kind=agent&project_id=p-1')
})
it('reads an authorized task outside the currently loaded directory page', async () => {
 const fetch = vi.fn().mockResolvedValue(new Response('{"id":"t-2"}')); vi.stubGlobal('fetch', fetch)
 expect(await invoke('GET', '/lumo/api/delegations/t-2?realm=forged')).toEqual({ status: 200, body: { id: 't-2' } }); expect(fetch.mock.calls[0]![0]).toBe('http://governance.test/v1/delegations/t-2')
})
it('forwards only bounded flow inbox and independent evidence catalog queries', async () => {
 const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response('{"items":[],"next_cursor":""}'))); vi.stubGlobal('fetch', fetch)
 const settings = { ...config, flowsUrl: 'http://flows.test' }
 await invoke('GET', '/lumo/api/workforce/flow-inbox?cursor=42', undefined, settings)
 expect(fetch.mock.calls[0]![0]).toBe('http://flows.test/v1/workforce/flow-inbox?cursor=42')
 await invoke('GET', '/lumo/api/tasks/task/runs/run/trusted-delivery/evidence?cursor=artifact-1')
 expect(fetch.mock.calls[1]![0]).toBe('http://governance.test/v1/tasks/task/runs/run/trusted-delivery/evidence?cursor=artifact-1')
 expect(fetch.mock.calls[1]![1].headers).toMatchObject({ 'X-Lumo-Realm': 'realm-a', 'X-Lumo-User': 'alice' })
 expect((await invoke('GET','/lumo/api/workforce/flow-inbox?user=forged',undefined,settings)).status).toBe(400)
 expect((await invoke('GET','/lumo/api/tasks/task/runs/run/trusted-delivery/evidence?cursor=a&cursor=b')).status).toBe(400)
 expect((await invoke('POST','/lumo/api/tasks/task/runs/run/trusted-delivery/evidence',{})).status).toBe(405)
 expect(fetch).toHaveBeenCalledTimes(2)
})

it('binds draft registration and activation to safe gateway paths, reviewed version and server identity', async () => {
 const settings = { ...config, connectorUrl: 'http://connectors.test' }
 const fetch = vi.fn().mockResolvedValueOnce(Response.json({ valid: true }))
   .mockResolvedValueOnce(Response.json({ id: 'orders', version: 1, enabled: false }))
   .mockResolvedValueOnce(Response.json({ error: 'stale' }, { status: 409 }))
   .mockResolvedValueOnce(new Response(null, { status: 204 }))
 vi.stubGlobal('fetch', fetch)
 const base = '/lumo/api/connectors/orders'
 const upstream = 'http://connectors.test/connectors/orders'
 const body = { name: 'Orders', enabled: false, version: 0 }
 expect((await invoke('POST', base + '/validate', body, settings)).status).toBe(200)
 expect(fetch.mock.calls[0]).toMatchObject([upstream + '/validate', { method: 'POST', body: JSON.stringify(body) }])
 expect((await invoke('PUT', base + '/draft', body, settings)).status).toBe(200)
 expect(fetch.mock.calls[1]).toMatchObject([upstream + '/draft', { method: 'PUT', body: JSON.stringify(body) }])
 expect(await invoke('POST', base + '/enable-reviewed', { expectedVersion: 1 }, settings)).toEqual({ status: 409, body: { error: 'stale' } })
 expect(fetch.mock.calls[2]).toMatchObject([upstream + '/enable-reviewed',
  { method: 'POST', body: '{"expectedVersion":1}', headers: { 'X-Lumo-Realm': 'realm-a', 'X-Lumo-User': 'alice' } }])
 expect((await invoke('POST', base + '/enable', { expectedVersion: 2 }, { ...settings, deploymentMode: 'standalone' })).status).toBe(204)
 expect(fetch.mock.calls[3]![0]).toBe(upstream + '/enable-reviewed')
 for (const payload of [undefined, {}, { expectedVersion: 0 }, { expectedVersion: 1.1 }, { expectedVersion: 1, realm: 'other' }]) {
   expect((await invoke('POST', base + '/enable', payload, settings)).status).toBe(400)
 }
 expect((await invoke('POST', base + '/enable?version=2', { expectedVersion: 2 }, settings)).status).toBe(400)
 expect((await invoke('PUT', base, body, { ...settings, deploymentMode: 'standalone' })).status).toBe(403)
 expect((await invoke('POST', base + '/enable', { expectedVersion: 1 }, { ...settings, deploymentMode: 'local' })).status).toBe(403)
 expect(fetch).toHaveBeenCalledTimes(4)
})
