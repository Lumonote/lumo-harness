import { afterEach, expect, it, vi } from 'vitest'
import { maxBytes, TaskSourceError } from '../src/task-source-core.ts'
import { dockerSource, kubernetesSource, validRuntimeOptions } from '../src/task-source-runtime.ts'
import { connectionDispatcher } from '../src/connection-network.ts'

const { execFile, fetch } = vi.hoisted(() => ({ execFile: vi.fn(), fetch: vi.fn() }))
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), execFile }))
vi.mock('undici', async importOriginal => ({ ...await importOriginal<typeof import('undici')>(), fetch }))
afterEach(() => { execFile.mockReset(); fetch.mockReset() })

const signal = new AbortController().signal
const env = {
  HOME: '/mock', KUBECONFIG: '/mock/config', K8S_CONTEXT: 'arn:aws:eks:region:account:cluster/test', K8S_NAMESPACE: 'test-1', LUMO_TASK_SOURCE_TIMEOUT: '23',
  DOCKER_CONTEXT: 'desktop-linux', DOCKER_CONFIG: '/mock/docker', JIRA_API_TOKEN: 'private', ZADIG_TOKEN: 'secret',
}
const lookup = (bin: string) => '/mock/' + bin
function runtimeSources(settings: NodeJS.ProcessEnv, find: (bin: string) => string | undefined) {
  return [kubernetesSource(settings, find), dockerSource(settings, find)]
}
function read(id: string, stdout: string, settings: NodeJS.ProcessEnv = env, error?: Error) {
  execFile.mockImplementationOnce((_bin, _args, _options, done) => {
    done(error, stdout, 'sensitive diagnostic')
    return {}
  })
  const capability = runtimeSources(settings, lookup).flatMap(source => source.capabilities).find(item => item.id === id)
  return capability!.read!(signal)
}

it('detects CLI availability without launching processes or disclosing local connection details', () => {
  const available = runtimeSources(env, lookup)
  expect(available.map(source => source.id)).toEqual(['k8s', 'docker'])
  expect(available.flatMap(source => source.capabilities).every(capability => capability.kind === 'ops' && capability.read)).toBe(true)
  expect(JSON.stringify(available)).not.toMatch(/arn:aws|test-1|\/mock|desktop-linux|private|secret/u)
  expect(runtimeSources(env, () => undefined).flatMap(source => source.capabilities).some(capability => capability.read)).toBe(false)
  expect(execFile).not.toHaveBeenCalled()
})

it.each([
  ['k8s', { K8S_NAMESPACE: '--all-namespaces' }],
  ['k8s', { K8S_NAMESPACE: 'prod\n' }],
  ['k8s', { K8S_CONTEXT: 'a --token=bad' }],
  ['docker', { DOCKER_CONTEXT: '../invalid' }],
  ['docker', { DOCKER_CONTEXT: 'x\u0000' }],
] as const)('rejects invalid %s scope instead of falling back to the current context', (source, invalid) => {
  const settings = { ...env, ...invalid }
  expect(validRuntimeOptions(settings)).toBe(false)
  for (const item of runtimeSources(settings, lookup)) {
    expect(item.capabilities.every(capability => !capability.read)).toBe(item.id === source)
  }
  expect(execFile).not.toHaveBeenCalled()
})

it('reads only the selected kubectl columns and separates CLI environments', async () => {
  const data = await read('pods', 'test-1|web|Running|true false\ntest-1|db|Pending|\n')
  expect(data.projects).toEqual([{ id: 'test-1', title: 'test-1' }])
  expect(data.tasks).toEqual([
    { projectId: 'test-1', id: 'Pod/web', title: 'web', state: 'Running · 容器就绪 1/2' },
    { projectId: 'test-1', id: 'Pod/db', title: 'db', state: 'Pending' },
  ])
  const [bin, args, options] = execFile.mock.calls[0]!
  expect(bin).toBe('/mock/kubectl')
  expect(args).toEqual(['get', 'pods', '--request-timeout=23s', '-o',
    'jsonpath={range .items[*]}{.metadata.namespace}|{.metadata.name}|{.status.phase}|{.status.containerStatuses[*].ready}{"\\n"}{end}',
    '--context=' + env.K8S_CONTEXT, '--namespace=test-1'])
  expect(options).toMatchObject({ cwd: env.HOME, signal, timeout: 23_000, maxBuffer: maxBytes })
  expect(options.env).toEqual({ HOME: env.HOME, KUBECONFIG: env.KUBECONFIG })
  expect(options.shell).toBeFalsy()
})

it('reports deployment readiness and service ports independently', async () => {
  expect((await read('deployments', 'test-1|web||3')).tasks[0]?.state).toBe('副本就绪 0/3')
  expect((await read('services', 'test-1|web|ClusterIP|80 443')).tasks[0]?.state).toBe('ClusterIP · 端口 80 443')
  expect(execFile.mock.calls.map(call => call[1].slice(0, 2))).toEqual([['get', 'deployments'], ['get', 'services']])
})

it('requests Docker status without commands, mounts or labels and keeps separate tags for a shared image ID', async () => {
  const data = await read('containers', 'proxy:1|gateway|123456abcdef|Up 5 hours\r\n')
  expect(data.tasks).toEqual([{ id: '123456abcdef', title: 'gateway', projectId: 'proxy:1', state: 'Up 5 hours' }])
  const [bin, args, options] = execFile.mock.calls[0]!
  expect(bin).toBe('/mock/docker')
  expect(args).toEqual(['container', 'ls', '--last=50', '--format', '{{.Image}}|{{.Names}}|{{.ID}}|{{.Status}}'])
  expect(options.env).toEqual({ HOME: env.HOME, DOCKER_CONTEXT: env.DOCKER_CONTEXT, DOCKER_CONFIG: env.DOCKER_CONFIG })
  const images = await read('images', 'proxy|123456abcdef|1|12MB\nproxy|123456abcdef|stable|12MB')
  expect(execFile.mock.calls[1]![1]).toEqual(['image', 'ls', '--format', '{{.Repository}}|{{.ID}}|{{.Tag}}|{{.Size}}'])
  expect(images.projects).toEqual([{ id: 'proxy', title: 'proxy' }])
  expect(images.tasks.map(task => task.id)).toEqual(['123456abcdef:1', '123456abcdef:stable'])
})

it('limits results, handles empty lists and suppresses CLI errors and malformed output', async () => {
  expect((await read('images', 'proxy|123456abcdef|1|12MB\n'.repeat(51))).tasks).toHaveLength(50)
  await expect(read('services', '')).resolves.toEqual({ projects: [], tasks: [] })
  await expect(read('images', 'sensitive output')).rejects.toThrow(TaskSourceError)
  await expect(read('containers', 'sensitive output', env, new Error('sensitive error'))).rejects.toThrow(/^读取失败，请检查命令行工具、当前连接和读取权限。$/u)
})

it('uses the current CLI connection when no overrides are specified and applies a per-source limit', async () => {
  const settings = { LUMO_TASK_SOURCE_LIMIT: '1' }
  const pods = await read('pods', 'dev|web|Running|true\ndev|db|Pending|\n', settings)
  expect(pods.tasks.map(row => row.title)).toEqual(['web'])
  expect(execFile.mock.calls[0]![1].join(' ')).not.toMatch(/--context|--namespace|--all-namespaces/u)
  await read('containers', '', settings)
  expect(execFile.mock.calls[1]![1]).toContain('--last=1')
})

it('does not start a process after cancellation', async () => {
  const pod = runtimeSources(env, lookup)[0]!.capabilities[0]!
  await expect(pod.read!(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(execFile).not.toHaveBeenCalled()
})

const api = {
  K8S_BASE_URL: 'https://cluster.example.test:6443/gateway/', K8S_NAMESPACE: 'team-a', K8S_TOKEN: 'private-k8s', K8S_API_PATH: '/east/',
  DOCKER_BASE_URL: 'https://engine.example.test/', DOCKER_TOKEN: 'private-docker', DOCKER_API_PATH: '/v1.48',
  LUMO_TASK_SOURCE_LIMIT: '2',
}

it('uses authenticated Kubernetes HTTPS endpoints confined to one namespace and omits manifests and secrets', async () => {
  const find = vi.fn(lookup)
  const adapter = kubernetesSource(api, find)
  const metadata = { namespace: 'team-a', name: 'web', annotations: { secret: 'sensitive' } }
  expect(validRuntimeOptions(api)).toBe(true)
  expect(fetch).not.toHaveBeenCalled()
  const results = []
  for (const capability of adapter.capabilities) {
    fetch.mockResolvedValueOnce(Response.json({ items: [{
      metadata, spec: { containers: [{ env: [{ value: 'sensitive' }] }], replicas: 3, type: 'ClusterIP', ports: [{ port: 80 }, { port: 443 }] },
      status: { phase: 'Running', readyReplicas: 2, containerStatuses: [{ ready: false }, { ready: true }] },
    }] }))
    results.push(await capability.read!(signal))
  }
  expect(results.map(data => data.tasks[0]?.state)).toEqual(['Running · 容器就绪 1/2', '副本就绪 2/3', 'ClusterIP · 端口 80 443'])
  expect(JSON.stringify({ adapter, results })).not.toMatch(/sensitive|private-|example.test|containers/u)
  const root = 'https://cluster.example.test:6443/gateway/east'
  expect(fetch.mock.calls.map(call => call[0])).toEqual([
    root + '/api/v1/namespaces/team-a/pods?limit=2',
    root + '/apis/apps/v1/namespaces/team-a/deployments?limit=2',
    root + '/api/v1/namespaces/team-a/services?limit=2',
  ])
  for (const [, options] of fetch.mock.calls) {
    expect(options.headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer private-k8s' })
    expect(options.dispatcher).toBe(connectionDispatcher('private'))
    expect(options.redirect).toBe('error')
    expect(options.signal).toBe(signal)
    expect(options.body).toBeUndefined()
  }
  fetch.mockResolvedValueOnce(Response.json({ items: [{ metadata: { ...metadata, namespace: 'other' } }] }))
  await expect(adapter.capabilities[0]!.read!(signal)).rejects.toThrow(TaskSourceError)
  expect(find).not.toHaveBeenCalled()
})

it('reads Docker summaries from a bearer-authenticated proxy, handling registry ports and multiple image tags', async () => {
  const find = vi.fn(lookup)
  const adapter = dockerSource(api, find)
  fetch.mockResolvedValueOnce(Response.json([{
    Id: '1234567890abcdef', Names: ['/frontend'], Image: 'proxy:1', Status: 'Up 1 hour', Mounts: ['sensitive'], Command: 'sensitive',
  }])).mockResolvedValueOnce(Response.json([{
    Id: 'sha256:abcdef1234567890', RepoTags: ['repo:5050/proxy:1', 'repo:5050/proxy:stable', 'repo:5050/proxy:hidden'], Size: 12000000,
    Labels: { secret: 'sensitive' },
  }]))
  const containers = await adapter.capabilities[0]!.read!(signal)
  const images = await adapter.capabilities[1]!.read!(signal)
  expect(containers.tasks).toEqual([{ id: '1234567890ab', title: 'frontend', projectId: 'proxy:1', state: 'Up 1 hour' }])
  expect(images.tasks.map(row => row.title)).toEqual(['repo:5050/proxy:1', 'repo:5050/proxy:stable'])
  expect(images.tasks[0]).toMatchObject({ id: 'abcdef123456:1', projectId: 'repo:5050/proxy', state: '12MB' })
  expect(JSON.stringify({ adapter, containers, images })).not.toMatch(/sensitive|private-|example.test/u)
  expect(fetch.mock.calls.map(call => call[0])).toEqual([
    'https://engine.example.test/v1.48/containers/json?all=1&limit=2',
    'https://engine.example.test/v1.48/images/json',
  ])
  for (const [, options] of fetch.mock.calls) {
    expect(options.headers).toEqual({ Accept: 'application/json', Authorization: 'Bearer private-docker' })
    expect(options.redirect).toBe('error')
    expect(options.dispatcher).toBe(connectionDispatcher('private'))
  }
  fetch.mockResolvedValueOnce(new Response('sensitive error', { status: 403 }))
  await expect(adapter.capabilities[0]!.read!(signal)).rejects.toThrow(/认证失败/u)
  expect(find).not.toHaveBeenCalled()
})

it('never falls back to a local CLI for incomplete, unsafe, or mixed HTTPS configurations', () => {
  const find = vi.fn(lookup)
  for (const settings of [
    { K8S_API_PATH: '/east' }, { K8S_TOKEN: 'token' }, { K8S_BASE_URL: api.K8S_BASE_URL },
    { ...api, K8S_BASE_URL: 'http://cluster.example.test' }, { ...api, K8S_NAMESPACE: '' },
    { ...api, K8S_CONTEXT: 'local' }, { ...api, K8S_API_PATH: '/../' }, { ...api, K8S_TOKEN: 'bad\nheader' },
  ]) {
    expect(validRuntimeOptions(settings)).toBe(false)
    expect(kubernetesSource(settings, find).capabilities.some(item => item.read)).toBe(false)
  }
  for (const settings of [
    { DOCKER_API_PATH: '/v1.48' }, { DOCKER_TOKEN: 'token' }, { DOCKER_BASE_URL: api.DOCKER_BASE_URL },
    { ...api, DOCKER_BASE_URL: 'https://127.0.0.1' }, { ...api, DOCKER_CONTEXT: 'local' }, { ...api, DOCKER_API_PATH: '//other' },
  ]) {
    expect(validRuntimeOptions(settings)).toBe(false)
    expect(dockerSource(settings, find).capabilities.some(item => item.read)).toBe(false)
  }
  expect(find).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
})
