import { afterEach, expect, it, vi } from 'vitest'
import { connectionDispatcher } from '../src/connection-network.ts'
import { zentaoSource } from '../src/task-source-zentao.ts'

const fetch = vi.hoisted(() => vi.fn())
vi.mock('undici', async importOriginal => ({ ...await importOriginal<typeof import('undici')>(), fetch }))
afterEach(() => { fetch.mockReset() })

const env = { ZENTAO_BASE_URL: 'https://work.example.test:8443/zentao/', ZENTAO_TOKEN: 'zt-private',
  ZENTAO_EXECUTION_ID: '7', ZENTAO_PRODUCT_ID: '10', JIRA_API_TOKEN: 'jira-private' }
const signal = new AbortController().signal
const capability = (id: string, overrides: NodeJS.ProcessEnv = {}) => zentaoSource({ ...env, ...overrides }).capabilities.find(c => c.id === id)!

it('validates independent task and product scopes, site and API prefix before connecting', () => {
  expect(JSON.stringify(zentaoSource(env))).not.toMatch(/private|example\.test/u)
  for (const invalid of [{ ZENTAO_BASE_URL: 'http://host.test' }, { ZENTAO_BASE_URL: 'https://localhost' },
    { ZENTAO_API_PATH: '/proxy/../admin' }, { ZENTAO_API_PATH: '//host.test' }, { ZENTAO_API_VERSION: 'v3' }, { ZENTAO_TOKEN: '' }]) {
    expect(zentaoSource({ ...env, ...invalid }).capabilities.every(c => !c.read)).toBe(true)
  }
  expect(capability('tasks', { ZENTAO_EXECUTION_ID: '7/../9' }).read).toBeUndefined()
  expect(capability('tasks', { ZENTAO_PRODUCT_ID: '' }).read).toBeTypeOf('function')
  expect(capability('bugs', { ZENTAO_EXECUTION_ID: '' }).read).toBeTypeOf('function')
  expect(capability('stories', { ZENTAO_PRODUCT_ID: '0' }).read).toBeUndefined()
  expect(fetch).not.toHaveBeenCalled()
})

it('uses the v2 execution filter and keeps only bounded plain text and same-site links', async () => {
  fetch.mockResolvedValueOnce(Response.json({ status: 'success', tasks: [
    { id: '18', name: '修复', status: 'doing', desc: '<p>执行 &amp; 检查</p><img src="/private"><script>private</script>', assignedTo: 'private' },
    { id: '19', name: '超出限制' },
  ] }))
  const result = await capability('tasks', { LUMO_TASK_SOURCE_LIMIT: '1' }).read!(signal)
  expect(result).toEqual({
    projects: [{ id: '7', title: '执行 #7' }],
    tasks: [{ id: 'TASK-18', title: '修复', projectId: '7', url: env.ZENTAO_BASE_URL + 'task-view-18.html', state: 'doing', description: '执行 & 检查' }],
  })
  const [url, init] = fetch.mock.calls[0]!
  expect(url).toBe(env.ZENTAO_BASE_URL + 'api.php/v2/executions/7/tasks?status=assignedtome&recPerPage=1')
  expect(init.headers).toEqual({ Accept: 'application/json', Token: env.ZENTAO_TOKEN })
  expect(init.redirect).toBe('error')
  expect(init.signal).toBe(signal)
  expect(init.dispatcher).toBe(connectionDispatcher('private'))
  expect(init.body).toBeUndefined()
})

it.each([
  ['bugs', 'assigntome', 'BUG-20', 'steps'],
  ['stories', 'assignedtome', 'STORY-20', 'spec'],
])('uses the documented v2 %s browseType spelling through a reverse proxy', async (kind, filter, id, text) => {
  fetch.mockResolvedValueOnce(Response.json({ status: 'success', [kind]: [{ id: 20, title: '待处理', [text]: '细节' }, { id: '../1', title: '越界' }] }))
  const result = await capability(kind, { ZENTAO_API_PATH: '/proxy/api/' }).read!(signal)
  expect(result.tasks).toHaveLength(1)
  expect(result.tasks[0]).toMatchObject({ id, title: '待处理', description: '细节', projectId: '10' })
  expect(fetch.mock.calls[0]![0]).toBe(env.ZENTAO_BASE_URL + 'proxy/api/products/10/' + kind + '?browseType=' + filter + '&recPerPage=50')
})

it.each(['tasks', 'bugs'])('limits v1 %s results to the authenticated account', async kind => {
  const record = { title: '待处理', name: '待处理', status: { key: 'active', name: '激活' } }
  fetch.mockResolvedValueOnce(Response.json({ [kind]: [
    { ...record, id: 20, assignedTo: { account: 'alice' } }, { ...record, id: 21, assignedTo: 'alice' },
    { ...record, id: 22, assignedTo: 'bob' }, { ...record, id: 23 },
  ] })).mockResolvedValueOnce(Response.json({ profile: { account: 'alice', phone: 'private' } }))
  const result = await capability(kind, { ZENTAO_API_VERSION: 'v1' }).read!(signal)
  expect(result.tasks).toHaveLength(2)
  expect(result.tasks[0]?.state).toBe('激活')
  expect(JSON.stringify(result)).not.toMatch(/alice|bob|private|-22|-23/u)
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    env.ZENTAO_BASE_URL + 'api.php/v1/' + (kind === 'tasks' ? 'executions/7/tasks' : 'products/10/bugs') + '?limit=50',
    env.ZENTAO_BASE_URL + 'api.php/v1/user',
  ])
})

it('checks v1 story assignments on the server and rejects missing profiles and service errors', async () => {
  const v1 = { ZENTAO_API_VERSION: 'v1' }
  fetch.mockResolvedValueOnce(Response.json({ stories: [] }))
  await capability('stories', v1).read!(signal)
  expect(fetch.mock.calls[0]![0]).toBe(env.ZENTAO_BASE_URL + 'api.php/v1/products/10/stories?limit=50&status=assignedtome')
  expect(fetch).toHaveBeenCalledOnce()
  fetch.mockResolvedValueOnce(Response.json({ tasks: [] })).mockResolvedValueOnce(Response.json({ profile: {} }))
    .mockResolvedValueOnce(Response.json({ status: 'fail', message: 'private', bugs: [] }))
  await expect(capability('tasks', v1).read!(signal)).rejects.toThrow(/^禅道读取失败/u)
  await expect(capability('bugs').read!(signal)).rejects.toThrow('禅道读取失败，请检查 API 版本、令牌和访问权限。')
})
