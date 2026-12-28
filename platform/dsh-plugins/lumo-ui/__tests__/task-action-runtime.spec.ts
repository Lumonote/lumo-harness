import { afterEach, expect, it, vi } from 'vitest'
import { actionInput, type SourceAction } from '../src/task-action-core.ts'
import { dockerActions, kubernetesActions } from '../src/task-action-runtime.ts'
import { TaskSourceError } from '../src/task-source-core.ts'
import { connectionDispatcher } from '../src/connection-network.ts'

const { execFile, fetch } = vi.hoisted(() => ({ execFile: vi.fn(), fetch: vi.fn() }))
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), execFile }))
vi.mock('undici', async importOriginal => ({ ...await importOriginal<typeof import('undici')>(), fetch }))
afterEach(() => { execFile.mockReset(); fetch.mockReset() })

const signal = new AbortController().signal
const lookup = (bin: string) => '/test/' + bin
const cli = {
  HOME: '/test', PATH: '/test/bin', KUBECONFIG: '/test/kube', K8S_CONTEXT: 'dev', K8S_NAMESPACE: 'app',
  DOCKER_CONFIG: '/test/docker', DOCKER_CONTEXT: 'demo', DOCKER_HOST: 'tcp://unrelated', ZADIG_TOKEN: 'private',
}
const api = {
  K8S_BASE_URL: 'https://cluster.example.test/prefix', K8S_API_PATH: '/east', K8S_NAMESPACE: 'app', K8S_TOKEN: 'kube-private',
  DOCKER_BASE_URL: 'https://proxy.example.test', DOCKER_API_PATH: '/v1.48', DOCKER_TOKEN: 'docker-private',
}
function run(actions: SourceAction[], id: string, input: Record<string, string> = { name: 'web' }) {
  const action = actions.find(item => item.id === id)!
  return action.run!(actionInput(action, input), signal)
}
function command(stdout: string, error?: Error) {
  execFile.mockImplementationOnce((_bin, _args, _options, done) => {
    done(error, stdout, 'sensitive-error')
    return {}
  })
}
const empty = () => new Response(null, { status: 204 })

it('requires explicit CLI scopes or a complete HTTPS connection without any fallback', () => {
  const find = vi.fn(lookup)
  for (const settings of [
    {}, { K8S_CONTEXT: 'dev' }, { K8S_NAMESPACE: 'app' }, { ...cli, K8S_NAMESPACE: '--all' },
    { ...cli, K8S_TOKEN: 'token' }, { ...api, K8S_CONTEXT: 'dev' }, { ...api, K8S_API_PATH: '/..' },
    { ...api, K8S_BASE_URL: 'http://cluster.example.test' },
  ]) expect(kubernetesActions(settings, find).every(action => !action.run)).toBe(true)
  for (const settings of [
    {}, { ...cli, DOCKER_CONTEXT: '--help' }, { ...cli, DOCKER_TOKEN: 'token' },
    { ...api, DOCKER_BASE_URL: 'https://127.0.0.1' }, { ...api, DOCKER_CONTEXT: 'dev' }, { DOCKER_API_PATH: '/v1.48' },
  ]) expect(dockerActions(settings, find).every(action => !action.run)).toBe(true)
  expect(find).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
  expect(execFile).not.toHaveBeenCalled()
})

it('validates identifiers and positive replica limits before any request, keeping stop and scale separate', () => {
  for (const create of [kubernetesActions, dockerActions]) {
    const actions = create(api, lookup)
    expect(actions.map(action => action.id)).toEqual(['start', 'stop', 'restart', 'scale'])
    expect(JSON.stringify(actions)).not.toContain('private')
    for (const name of ['--all', 'a/../pods', 'web=2', 'a?token', 'web *', 'a;exit', 'web\nstop']) {
      expect(() => actionInput(actions[0]!, { name })).toThrow(TaskSourceError)
    }
    const scale = actions[3]!
    for (const replicas of ['0', '101', '-1', '00', '1e1', '1.2', '1\n2']) {
      expect(() => actionInput(scale, { name: 'web', replicas })).toThrow(TaskSourceError)
    }
    expect(() => actionInput(actions[1]!, { name: 'web', replicas: '2' })).toThrow(TaskSourceError)
    expect(actionInput(scale, { name: 'web', replicas: '100' }).replicas).toBe('100')
    const custom = create({ ...api, K8S_MAX_REPLICAS: '3', DOCKER_MAX_REPLICAS: '3' }, lookup)[3]!
    expect(() => actionInput(custom, { name: 'web', replicas: '4' })).toThrow(TaskSourceError)
    expect(create({ ...api, K8S_MAX_REPLICAS: '0', DOCKER_MAX_REPLICAS: '10001' }, lookup).map(a => !!a.run)).toEqual([true, true, true, false])
  }
  expect(() => actionInput(kubernetesActions(api, lookup)[0]!, { name: 'Web_bad' })).toThrow(TaskSourceError)
  expect(fetch).not.toHaveBeenCalled()
  expect(execFile).not.toHaveBeenCalled()
})

it('pins kubectl to a context and namespace, guards zero-to-one start and uses fixed rollout arguments', async () => {
  const actions = kubernetesActions(cli, lookup)
  expect(actions[0]?.target).toContain('上下文 dev · 命名空间 app')
  for (const action of actions) {
    command('sensitive output')
    expect(await run(actions, action.id, action.id === 'scale' ? { name: 'web', replicas: '4' } : undefined)).not.toContain('sensitive')
  }
  const scope = ['--context=dev', '--namespace=app', '--request-timeout=15s']
  expect(execFile.mock.calls.map(call => call[1])).toEqual([
    ['scale', 'deployment/web', '--replicas=1', '--current-replicas=0', ...scope],
    ['scale', 'deployment/web', '--replicas=0', ...scope],
    ['rollout', 'restart', 'deployment/web', ...scope],
    ['scale', 'deployment/web', '--replicas=4', ...scope],
  ])
  for (const [bin, , options] of execFile.mock.calls) {
    expect(bin).toBe('/test/kubectl')
    expect(options.env).toEqual({ HOME: cli.HOME, PATH: cli.PATH, KUBECONFIG: cli.KUBECONFIG })
    expect(options).toMatchObject({ shell: false, timeout: 15_000, signal })
  }
})

it('runs Docker commands only against the explicit context and pins service scaling to the inspected ID', async () => {
  const actions = dockerActions(cli, lookup)
  for (const op of ['start', 'stop', 'restart']) {
    command('sensitive output')
    expect(await run(actions, op)).not.toContain('sensitive')
  }
  command('abc123|web\n')
  command('sensitive output')
  await run(actions, 'scale', { name: 'web', replicas: '2' })
  expect(execFile.mock.calls.map(call => call[1])).toEqual([
    ['--context=demo', 'container', 'start', 'web'],
    ['--context=demo', 'container', 'stop', 'web'],
    ['--context=demo', 'container', 'restart', 'web'],
    ['--context=demo', 'service', 'inspect', '--format', '{{if .Spec.Mode.Replicated}}{{.ID}}|{{.Spec.Name}}{{end}}', 'web'],
    ['--context=demo', 'service', 'scale', '--detach=true', 'abc123=2'],
  ])
  for (const [bin, , options] of execFile.mock.calls) {
    expect(bin).toBe('/test/docker')
    expect(options.env).toEqual({ HOME: cli.HOME, PATH: cli.PATH, DOCKER_CONFIG: cli.DOCKER_CONFIG })
    expect(options.shell).toBe(false)
  }
  for (const output of ['', 'abc123|other', '--bad|web']) {
    command(output)
    await expect(run(actions, 'scale', { name: 'web', replicas: '2' })).rejects.toThrow(TaskSourceError)
  }
  expect(execFile).toHaveBeenCalledTimes(8)
  command('', new Error('sensitive error'))
  await expect(run(actions, 'stop')).rejects.toThrow(/^命令执行未确认成功，请先核对目标资源状态和操作权限。$/u)
})

const deployment = 'https://cluster.example.test/prefix/east/apis/apps/v1/namespaces/app/deployments/web'
const metadata = { name: 'web', namespace: 'app', resourceVersion: '42' }
it('preserves resourceVersion on start, handles omitted zero replicas and patches only deployment fields', async () => {
  const actions = kubernetesActions(api, lookup)
  fetch.mockResolvedValueOnce(Response.json({ metadata, spec: {} })).mockResolvedValueOnce(empty())
    .mockResolvedValueOnce(empty()).mockResolvedValueOnce(empty()).mockResolvedValueOnce(empty())
  await run(actions, 'start')
  await run(actions, 'stop')
  await run(actions, 'scale', { name: 'web', replicas: '3' })
  await run(actions, 'restart')
  expect(fetch.mock.calls.map(([url, options]) => [url, options.method])).toEqual([
    [deployment + '/scale', 'GET'], [deployment + '/scale', 'PATCH'], [deployment + '/scale', 'PATCH'],
    [deployment + '/scale', 'PATCH'], [deployment, 'PATCH'],
  ])
  const bodies = fetch.mock.calls.slice(1).map(([, options]) => {
    expect(options.redirect).toBe('error')
    expect(options.headers.Authorization).toBe('Bearer kube-private')
    expect(options.headers['Content-Type']).toBe('application/merge-patch+json')
    expect(options.dispatcher).toBe(connectionDispatcher('private'))
    return JSON.parse(options.body)
  })
  expect(bodies).toEqual([
    { metadata: { resourceVersion: '42' }, spec: { replicas: 1 } },
    { spec: { replicas: 0 } }, { spec: { replicas: 3 } },
    { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': expect.stringMatching(/Z$/u) } } } } },
  ])
  expect(execFile).not.toHaveBeenCalled()
})

it('never starts by scaling down an active deployment or updating an unverified resource', async () => {
  const actions = kubernetesActions(api, lookup)
  for (const response of [{ metadata, spec: { replicas: 3 } }, { metadata: { ...metadata, namespace: 'other' }, spec: {} }, { metadata }]) {
    fetch.mockResolvedValueOnce(Response.json(response))
    await expect(run(actions, 'start')).rejects.toThrow(TaskSourceError)
  }
  expect(fetch.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true)
})

const proxy = 'https://proxy.example.test/v1.48'
it('uses only the three declared container endpoints and sends no user-defined body', async () => {
  const actions = dockerActions(api, lookup)
  for (const operation of ['start', 'stop', 'restart']) {
    fetch.mockResolvedValueOnce(empty())
    await run(actions, operation)
    const [url, options] = fetch.mock.calls.at(-1)!
    expect(url).toBe(proxy + '/containers/web/' + operation)
    expect(options).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer docker-private' } })
    expect(options.body).toBeUndefined()
  }
})

const spec = { Name: 'web', Mode: { Replicated: { Replicas: 2 } }, TaskTemplate: { ContainerSpec: { Env: ['KEY=private'] } }, Labels: { project: 'web' } }
const service = { ID: 'abc123', Version: { Index: 12 }, Spec: spec, PreviousSpec: { secret: 'unused' } }
it('sends the original Swarm spec with only Replicas changed and never discloses it or upstream warnings', async () => {
  const actions = dockerActions(api, lookup)
  fetch.mockResolvedValueOnce(Response.json(service)).mockResolvedValueOnce(Response.json({ Warnings: ['private'] }))
  const message = await run(actions, 'scale', { name: 'web', replicas: '5' })
  expect(message).not.toContain('private')
  expect(fetch.mock.calls.map(([url, options]) => [url, options.method])).toEqual([
    [proxy + '/services/web', 'GET'], [proxy + '/services/abc123/update?version=12', 'POST'],
  ])
  expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ ...spec, Mode: { Replicated: { Replicas: 5 } } })
})

it('rejects non-replicated services, malformed inspection results and conflicting updates without retry', async () => {
  const actions = dockerActions(api, lookup)
  const scale = () => run(actions, 'scale', { name: 'web', replicas: '2' })
  for (const response of [
    { ...service, Spec: { ...spec, Mode: { Global: {} } } },
    { ...service, Spec: { ...spec, Mode: { ReplicatedJob: {} } } },
    { ...service, ID: '../other' }, { ...service, Version: { Index: 0 } }, { ...service, Spec: { ...spec, Name: 'other' } },
  ]) {
    fetch.mockResolvedValueOnce(Response.json(response))
    await expect(scale()).rejects.toThrow(TaskSourceError)
  }
  expect(fetch.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true)
  fetch.mockResolvedValueOnce(Response.json(service)).mockResolvedValueOnce(new Response('private', { status: 409 }))
  await expect(scale()).rejects.toThrow(/目标状态冲突/u)
  expect(fetch).toHaveBeenCalledTimes(7)
})

it('aborts before dispatch, including between inspection and mutation', async () => {
  await expect(dockerActions(cli, lookup)[0]!.run!({ name: 'web' }, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(execFile).not.toHaveBeenCalled()
  const controller = new AbortController()
  fetch.mockImplementationOnce(() => { controller.abort(); return Response.json(service) })
  await expect(dockerActions(api, lookup)[3]!.run!({ name: 'web', replicas: '2' }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetch).toHaveBeenCalledTimes(1)
})
