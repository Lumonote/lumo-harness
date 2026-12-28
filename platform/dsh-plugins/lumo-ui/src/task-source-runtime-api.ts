import { apiPrefix, field, object, readLimit, request, rows, serverBase, TaskSourceError } from './task-source-core.ts'

export type RuntimeRow = [group: string, name: string, value: string, detail: string]
export type KubernetesResource = 'pods' | 'services' | 'deployments'
type DockerResource = 'containers' | 'images'
type Target<T> = 'cli' | undefined | ((resource: T, signal: AbortSignal) => Promise<RuntimeRow[]>)

// An incomplete HTTPS configuration must never redirect a read to the local CLI.
function endpoint(raw: string | undefined, path: string | undefined, secret: string | undefined, context: string | undefined) {
  if (!raw && !path && !secret) return 'cli'
  const base = serverBase(raw), prefix = apiPrefix(path, ''), token = secret?.trim()
  if (context || !base || prefix === undefined || !token || !/^[!-~]+$/u.test(token)) return
  return (suffix: string, signal: AbortSignal) => request(base + prefix + suffix, { Authorization: 'Bearer ' + token }, signal, undefined, true)
}

export function kubernetesTarget(env: NodeJS.ProcessEnv): Target<KubernetesResource> {
  const context = env.K8S_CONTEXT, namespace = env.K8S_NAMESPACE
  if (context && !/^[a-zA-Z0-9][a-zA-Z0-9._:@+/-]{0,511}$/u.test(context)) return
  if (namespace && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(namespace)) return
  const get = endpoint(env.K8S_BASE_URL, env.K8S_API_PATH, env.K8S_TOKEN, context)
  if (!get || get === 'cli') return get
  if (!namespace) return
  const limit = readLimit(env)
  return async (resource, signal) => {
    const api = resource === 'deployments' ? '/apis/apps/v1' : '/api/v1'
    const data = await get(api + '/namespaces/' + namespace + '/' + resource + '?limit=' + limit, signal)
    return rows(object(data)['items']).slice(0, limit).map((item): RuntimeRow => {
      const meta = object(item['metadata']), spec = object(item['spec']), status = object(item['status'])
      const name = field(meta['name'], 253)
      if (meta['namespace'] !== namespace || !name) throw new TaskSourceError('资源名称或命名空间异常。')
      if (resource === 'deployments') return [namespace, name, field(status['readyReplicas']), field(spec['replicas'])]
      if (resource === 'services') {
        const ports = rows(spec['ports'] ?? []).map(entry => field(entry['port'])).join(' ')
        return [namespace, name, field(spec['type']), ports]
      }
      const ready = rows(status['containerStatuses'] ?? []).map(entry => String(entry['ready'] === true)).join(' ')
      return [namespace, name, field(status['phase']), ready]
    })
  }
}

function sizeLabel(bytes: unknown) {
  if (typeof bytes !== 'number' || bytes < 0 || !Number.isFinite(bytes)) return ''
  const units = ['B', 'kB', 'MB', 'GB', 'TB']
  let size = bytes, index = 0
  while (size >= 1000 && index < units.length - 1) { size /= 1000; index++ }
  return String(Number(size.toPrecision(3))) + units[index]
}

export function dockerTarget(env: NodeJS.ProcessEnv): Target<DockerResource> {
  const context = env.DOCKER_CONTEXT
  if (context && !/^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,254}$/u.test(context)) return
  const get = endpoint(env.DOCKER_BASE_URL, env.DOCKER_API_PATH, env.DOCKER_TOKEN, context)
  if (!get || get === 'cli') return get
  const limit = readLimit(env)
  return async (resource, signal) => {
    const path = resource === 'containers' ? '/containers/json?all=1&limit=' + limit : '/images/json'
    const result: RuntimeRow[] = []
    for (const item of rows(await get(path, signal))) {
      const id = field(item['Id']).replace(/^sha256:/u, '').slice(0, 12)
      if (!id) throw new TaskSourceError('Docker 未返回资源编号。')
      if (resource === 'containers') {
        const names = item['Names']
        const title = Array.isArray(names) ? field(names[0]).replace(/^\//u, '') : ''
        result.push([field(item['Image'], 512) || id, title || id, id, field(item['Status']) || field(item['State'])])
      } else {
        const tags = item['RepoTags']
        for (const raw of Array.isArray(tags) && tags.length ? tags.slice(0, limit) : ['<none>:<none>']) {
          const tag = field(raw, 512), colon = tag.lastIndexOf(':')
          if (colon <= tag.lastIndexOf('/') || !tag.slice(colon + 1)) throw new TaskSourceError('Docker 镜像标签格式异常。')
          result.push([tag.slice(0, colon), id, tag.slice(colon + 1), sizeLabel(item['Size'])])
          if (result.length >= limit) break
        }
      }
      if (result.length >= limit) break
    }
    return result
  }
}
