import { afterEach, expect, it, vi } from 'vitest'
import { actionInput } from '../src/task-action-core.ts'
import { zentaoActions } from '../src/task-action-zentao.ts'
import { TaskSourceError } from '../src/task-source-core.ts'

const fetch = vi.hoisted(() => vi.fn())
vi.mock('undici', async importOriginal => ({ ...await importOriginal<typeof import('undici')>(), fetch }))
afterEach(() => { fetch.mockReset() })

const env = { ZENTAO_BASE_URL: 'https://work.example.test:8443/zentao/', ZENTAO_TOKEN: 'zt-private',
  ZENTAO_EXECUTION_ID: '7', ZENTAO_PRODUCT_ID: '10', JIRA_API_TOKEN: 'jira-private' }
const signal = new AbortController().signal
const action = (id: string, options: NodeJS.ProcessEnv = {}) => zentaoActions({ ...env, ...options }).find(a => a.id === id)!
const respond = (...bodies: unknown[]) => { for (const body of bodies) fetch.mockResolvedValueOnce(Response.json(body)) }

it('keeps descriptors but disables writes without an explicit safe execution and endpoint', () => {
  expect(zentaoActions(env).map(a => a.id)).toEqual(['create-task', 'assign-task', 'update-task'])
  expect(JSON.stringify(zentaoActions(env))).not.toContain('private')
  for (const invalid of [{ ZENTAO_BASE_URL: 'http://host.test' }, { ZENTAO_API_PATH: '/a/../admin' }, { ZENTAO_API_VERSION: 'v3' },
    { ZENTAO_TOKEN: '' }, { ZENTAO_EXECUTION_ID: '' }, { ZENTAO_EXECUTION_ID: '0' }, { ZENTAO_EXECUTION_ID: '9999999999999999' }]) {
    const actions = zentaoActions({ ...env, ...invalid })
    expect(actions).toHaveLength(3)
    expect(actions.every(a => !a.run && a.setup)).toBe(true)
  }
  expect(fetch).not.toHaveBeenCalled()
})

it('rejects invalid task numbers, empty edits, bad assignees, dates and estimates before confirmation', () => {
  expect(() => actionInput(action('create-task', { ZENTAO_API_VERSION: 'v1' }), { name: '未指定指派人' })).toThrow(TaskSourceError)
  expect(actionInput(action('create-task'), { name: '  仅任务名  ' })).toEqual({ name: '仅任务名' })
  expect(() => actionInput(action('create-task'), { name: '越界', executionID: '8' })).toThrow(TaskSourceError)
  expect(() => actionInput(action('update-task'), { taskId: '12', pri: '5' })).toThrow(TaskSourceError)
  for (const taskId of ['TASK-', 'BUG-12', '0', '1/../42', '9999999999999999', '2.5']) {
    expect(() => action('assign-task').validate!({ taskId, assignedTo: 'dev' })).toThrow(TaskSourceError)
  }
  for (const change of [{}, { deadline: '2025-02-29' }, { estStarted: '2025-01-02', deadline: '2025-01-01' },
    { estimate: '-1' }, { estimate: '1e6' }, { name: 'a'.repeat(256) }]) {
    expect(() => action('update-task').validate!({ taskId: '12', ...change })).toThrow(TaskSourceError)
  }
  expect(() => action('assign-task').validate!({ taskId: '1', assignedTo: 'one,two' })).toThrow(TaskSourceError)
  expect(() => action('update-task').validate!({ taskId: 'TASK-1', deadline: '2028-02-29' })).not.toThrow()
  expect(fetch).not.toHaveBeenCalled()
})

it.each(['v1', 'v2'])('creates a task with only the %s fields in the configured execution', async version => {
  const v1 = version === 'v1'
  const create = action('create-task', { ZENTAO_API_VERSION: version })
  expect(create.fields.filter(f => f.required).map(f => f.key)).toEqual(v1 ? ['name', 'type', 'assignedTo', 'estStarted', 'deadline'] : ['name'])
  expect(create.target).toContain('#7')
  respond(v1 ? { id: 18, execution: 7, status: 'wait', name: 'private' } : { id: '18', status: 'success', message: 'private' })
  const input = { name: '开发', assignedTo: 'dev', type: 'devel', estStarted: '2026-11-13', deadline: '2026-11-17' }
  const result = await create.run!({ ...input, pri: '1', estimate: '2.5', desc: '<b>详情</b>', executionID: '9', arbitrary: 'x' }, signal)
  expect(result).toBe('已创建任务 TASK-18。')
  expect(fetch).toHaveBeenCalledOnce()
  const [url, init] = fetch.mock.calls[0]!
  expect(url).toBe(env.ZENTAO_BASE_URL + 'api.php/' + version + (v1 ? '/executions/7' : '') + '/tasks')
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { Token: env.ZENTAO_TOKEN } })
  expect(JSON.parse(init.body)).toEqual({ ...input, pri: 1, estimate: 2.5, ...(!v1 && { desc: '&lt;b&gt;详情&lt;/b&gt;', executionID: 7 }) })
})

it.each(['v1', 'v2'])('checks %s membership before assigning and limits the PUT to assignedTo', async version => {
  const task = { id: '18', execution: 7, status: 'doing', name: 'private' }
  const v1 = version === 'v1'
  respond(v1 ? task : { status: 'success', task }, v1 ? task : { status: 'success' })
  const assign = action('assign-task', { ZENTAO_API_VERSION: version, ZENTAO_API_PATH: '/gateway/' })
  const result = await assign.run!({ taskId: 'TASK-18', assignedTo: 'alice', name: 'oops' }, signal)
  expect(result).toBe('已指派任务 TASK-18。')
  const url = env.ZENTAO_BASE_URL + 'gateway/tasks/18'
  expect(fetch.mock.calls.map(([path, init]) => [path, init.method])).toEqual([[url, 'GET'], [url, 'PUT']])
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ assignedTo: 'alice' })
})

it('checks the execution task list for status-only v2 detail responses and sends only selected edits', async () => {
  respond({ status: 'success' }, { status: 'success', tasks: [{ id: 12, execution: '7' }] }, { status: 'success' })
  const result = await action('update-task').run!({ taskId: '12', estimate: '0', assignedTo: 'ignored' }, signal)
  expect(result).toBe('已修改任务 TASK-12。')
  expect(fetch.mock.calls[1]![0]).toContain('/api.php/v2/executions/7/tasks?status=all')
  expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'GET', 'PUT'])
  expect(JSON.parse(fetch.mock.calls[2]![1].body)).toEqual({ estimate: 0 })
})

it('never edits a missing, mismatched, inaccessible or out-of-scope task', async () => {
  for (const detail of [{ id: 12, execution: 8 }, { id: 13, execution: 7 }, { status: 'fail', message: 'private' }, {}]) {
    respond(detail)
    await expect(action('update-task').run!({ taskId: '12', name: '改名' }, signal)).rejects.toThrow('本次未写入')
  }
  respond({ status: 'success' }, { status: 'success', tasks: [{ id: 12, execution: 10 }] })
  await expect(action('assign-task').run!({ taskId: '12', assignedTo: 'alice' }, signal)).rejects.toThrow('本次未写入')
  expect(fetch.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true)
})

it('rejects business errors and unconfirmed writes without retrying or forwarding upstream messages', async () => {
  respond({ status: 'fail', message: 'private' }, { status: 'success' }, { error: 'private' })
  for (const version of ['v2', 'v2', 'v1']) {
    await expect(action('create-task', { ZENTAO_API_VERSION: version }).run!({ name: '新增' }, signal)).rejects.toThrow(/^禅道未确认操作成功[^a-z]*$/u)
  }
  expect(fetch).toHaveBeenCalledTimes(3)
})
