import { afterEach, expect, it, vi } from 'vitest'
import { actionInput } from '../src/task-action-core.ts'
import { validateZadigOptions, zadigActions } from '../src/task-action-zadig.ts'

const fetch = vi.hoisted(() => vi.fn())
vi.mock('undici', async importOriginal => ({ ...await importOriginal<typeof import('undici')>(), fetch }))
afterEach(() => { fetch.mockReset() })
const signal = new AbortController().signal
const env = {
  ZADIG_BASE_URL: 'https://ci.example.test/team/', ZADIG_API_PATH: '/proxy/api/', ZADIG_TOKEN: 'secret',
  ZADIG_PROJECT: 'portal', ZADIG_WORKFLOW: 'build', ZADIG_RELEASE_WORKFLOW: 'deploy', ZADIG_ROLLBACK_WORKFLOW: 'restore',
  ZADIG_ENVIRONMENT: 'staging',
}
function action(id: string, extra: NodeJS.ProcessEnv = {}) {
  return zadigActions({ ...env, ...extra }).find(item => item.id === id)!
}
function run(id: string, raw: unknown, extra: NodeJS.ProcessEnv = {}) {
  const operation = action(id, extra)
  return operation.run!(actionInput(operation, raw), signal)
}

it('separates workflows and requires a configured deployment environment and safe parameters', () => {
  expect(action('trigger', { ZADIG_ENVIRONMENT: undefined }).run).toBeTypeOf('function')
  expect(action('release', { ZADIG_ENVIRONMENT: undefined }).run).toBeUndefined()
  expect(action('rollback', { ZADIG_ROLLBACK_WORKFLOW: '' }).run).toBeUndefined()
  for (const invalid of [{ ZADIG_RELEASE_WORKFLOW: 'build' }, { ZADIG_ROLLBACK_WORKFLOW: 'deploy' },
    { ZADIG_VERSION_PARAM: 'ENVIRONMENT' }, { ZADIG_ENVIRONMENT_PARAM: 'a.b' }, { ZADIG_ENVIRONMENT: 'x$()' }]) {
    expect(() => validateZadigOptions({ ...env, ...invalid })).toThrow()
    expect(zadigActions({ ...env, ...invalid }).every(item => item.setup && !item.run)).toBe(true)
  }
  for (const invalid of [{ ZADIG_BASE_URL: 'http://ci.test' }, { ZADIG_PROJECT: 'foo/../bar' },
    { ZADIG_API_PATH: '/../v1' }, { ZADIG_TOKEN: undefined }]) {
    expect(zadigActions({ ...env, ...invalid }).every(item => !item.run)).toBe(true)
  }
  expect(JSON.stringify(zadigActions(env))).not.toContain('secret')
  expect(fetch).not.toHaveBeenCalled()
})

it.each([['trigger', 'build'], ['release', 'deploy'], ['rollback', 'restore']] as const)(
  'submits %s to exactly the configured workflow and never accepts arbitrary job inputs', async (id, workflow) => {
    fetch.mockResolvedValueOnce(Response.json({ project_name: 'portal', workflow_name: 'secret', task_id: 23 }))
    const result = await run(id, id === 'trigger' ? {} : { version: 'v1.2.3' })
    expect(result).toContain(workflow + ' #23')
    expect(result).not.toContain('secret')
    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(env.ZADIG_BASE_URL + 'proxy/api/workflows/custom/task')
    expect(init).toMatchObject({ method: 'POST', signal, headers: { Authorization: 'Bearer secret' }, redirect: 'error' })
    expect(JSON.parse(init.body)).toEqual({
      project_key: 'portal', workflow_key: workflow, inputs: [],
      parameters: id === 'trigger' ? [] : [
        { name: 'ENVIRONMENT', type: 'string', value: 'staging' },
        { name: 'VERSION', type: 'string', value: 'v1.2.3' },
      ],
    })
  })

it('accepts only a version input and supports custom parameter names', async () => {
  for (const invalid of [{ version: '../x' }, { version: '$(echo x)' }, { version: 'v1', parameters: [] }, { version: 'v1', workflow: 'other' }]) {
    expect(() => run('release', invalid)).toThrow()
  }
  expect(() => run('trigger', { inputs: [] })).toThrow()
  expect(fetch).not.toHaveBeenCalled()
  fetch.mockResolvedValueOnce(Response.json({ task_id: 22 }))
  await run('rollback', { version: 'v1' }, { ZADIG_ENVIRONMENT_PARAM: 'target', ZADIG_VERSION_PARAM: 'tag' })
  expect(JSON.parse(fetch.mock.calls[0]![1].body).parameters.map((p: { name: string }) => p.name)).toEqual(['target', 'tag'])
})

it('does not report completion on business errors or unexpected responses', async () => {
  fetch.mockResolvedValueOnce(Response.json({ type: 'error', message: 'secret' }))
    .mockResolvedValueOnce(Response.json({ task_id: 5, project_name: 'other' }))
    .mockResolvedValueOnce(Response.json({ task_id: 'secret' }))
  await expect(run('trigger', {})).rejects.toThrow(/拒绝/u)
  await expect(run('trigger', {})).rejects.toThrow(/结果未知/u)
  await expect(run('trigger', {})).rejects.toThrow(/结果未知/u)
  expect(fetch).toHaveBeenCalledTimes(3)
})
