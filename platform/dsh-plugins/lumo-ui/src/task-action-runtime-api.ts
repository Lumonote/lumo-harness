import { actionRequest } from './task-action-core.ts'
import { apiPrefix, object, serverBase, TaskSourceError } from './task-source-core.ts'

export type RuntimeRunner = (operation: 'start' | 'stop' | 'restart' | 'scale', name: string, replicas: number, signal: AbortSignal) => Promise<void>

function endpoint(env: NodeJS.ProcessEnv, prefix: 'K8S' | 'DOCKER') {
  const base = serverBase(env[prefix + '_BASE_URL'])
  const path = apiPrefix(env[prefix + '_API_PATH'], '')
  const token = env[prefix + '_TOKEN']?.trim()
  if (!base || path === undefined || !token) return
  return { url: base + path, headers: { Authorization: 'Bearer ' + token } }
}

export function kubernetesApi(env: NodeJS.ProcessEnv): RuntimeRunner | undefined {
  const api = endpoint(env, 'K8S'), namespace = env.K8S_NAMESPACE
  if (!api || !namespace) return
  const deployments = api.url + '/apis/apps/v1/namespaces/' + namespace + '/deployments/'
  const patch = 'application/merge-patch+json'
  return async (operation, name, replicas, signal) => {
    const url = deployments + name
    if (operation === 'restart') {
      const annotations = { 'kubectl.kubernetes.io/restartedAt': new Date().toISOString() }
      await actionRequest(url, api.headers, signal, 'PATCH', { spec: { template: { metadata: { annotations } } } }, patch)
      return
    }
    const scale = url + '/scale'
    let metadata
    if (operation === 'start') {
      // ScaleSpec omits zero replicas in JSON. Pin the inspected version so an
      // intervening scale-up cannot accidentally be reduced to one replica.
      const current = object(await actionRequest(scale, api.headers, signal, 'GET'))
      const meta = object(current.metadata), spec = current.spec
      const resourceVersion = meta.resourceVersion
      if (meta.name !== name || meta.namespace !== namespace || typeof resourceVersion !== 'string' || !resourceVersion ||
        !spec || typeof spec !== 'object' || Array.isArray(spec)) throw new TaskSourceError('无法确认 Deployment 当前版本。')
      const desired = object(spec).replicas
      if (desired !== undefined && desired !== 0) throw new TaskSourceError('启动仅适用于当前期望副本数为 0 的 Deployment。')
      metadata = { resourceVersion }
    }
    signal.throwIfAborted()
    await actionRequest(scale, api.headers, signal, 'PATCH', { metadata, spec: { replicas } }, patch)
  }
}

export function checkedServiceId(id: unknown, actualName: unknown, requested: string): string {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9]{1,64}$/u.test(id) || (actualName !== requested && id !== requested)) {
    throw new TaskSourceError('请指定准确的 Swarm 服务名称或完整 ID。')
  }
  return id
}

export function dockerApi(env: NodeJS.ProcessEnv): RuntimeRunner | undefined {
  const api = endpoint(env, 'DOCKER')
  if (!api) return
  return async (operation, name, replicas, signal) => {
    if (operation !== 'scale') {
      await actionRequest(api.url + '/containers/' + name + '/' + operation, api.headers, signal, 'POST')
      return
    }
    const services = api.url + '/services/'
    const service = object(await actionRequest(services + name, api.headers, signal, 'GET'))
    const spec = object(service.Spec), mode = object(spec.Mode), replicated = mode.Replicated
    const id = checkedServiceId(service.ID, spec.Name, name)
    const version = object(service.Version).Index
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1 || !Object.keys(object(spec.TaskTemplate)).length) {
      throw new TaskSourceError('无法确认 Swarm 服务版本或完整配置。')
    }
    if (!replicated || typeof replicated !== 'object' || Array.isArray(replicated) || mode.Global || mode.ReplicatedJob || mode.GlobalJob) {
      throw new TaskSourceError('仅支持扩缩 Swarm replicated 模式的服务。')
    }
    // Docker replaces the entire spec. Keep it host-side, preserve all other
    // settings and never retry a version conflict against a different spec.
    const body = { ...spec, Mode: { ...mode, Replicated: { ...replicated, Replicas: replicas } } }
    signal.throwIfAborted()
    await actionRequest(services + id + '/update?version=' + version, api.headers, signal, 'POST', body)
  }
}
