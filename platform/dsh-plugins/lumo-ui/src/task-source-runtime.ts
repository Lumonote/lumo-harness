import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { field, maxBytes, readLimit, readTimeout, TaskSourceError, type SourceCapability, type TaskSourceAdapter, type TaskSourceTask } from './task-source-core.ts'
import { dockerTarget, kubernetesTarget, type KubernetesResource, type RuntimeRow } from './task-source-runtime-api.ts'

type ProjectedRow = (...columns: RuntimeRow) => TaskSourceTask & { projectId: string }
type Lookup = (bin: string) => string | undefined

export function validRuntimeOptions(env: NodeJS.ProcessEnv): boolean {
  return !!kubernetesTarget(env) && !!dockerTarget(env)
}

// Both transports expose only the same four columns per resource.
function reader<T>(target: 'cli' | undefined | ((resource: T, signal: AbortSignal) => Promise<RuntimeRow[]>),
  env: NodeJS.ProcessEnv, keys: string[], bin: string | undefined) {
  const childEnv: NodeJS.ProcessEnv = {}
  for (const key of ['HOME', 'USERPROFILE', 'SystemRoot', 'PATH', ...keys]) {
    if (env[key]) childEnv[key] = env[key]
  }
  const limit = readLimit(env)
  return (resource: T, args: string[], project: ProjectedRow): SourceCapability['read'] => {
    if (!target || (target === 'cli' && !bin)) return
    return async signal => {
      signal.throwIfAborted()
      const rows = target === 'cli' ? await readCli(bin!, childEnv, args, limit, readTimeout(env), signal) : await target(resource, signal)
      const tasks = rows.map(row => project(...row))
      if (tasks.some(task => !task.id)) throw new TaskSourceError('来源未返回资源编号。')
      const groups = new Set(tasks.map(task => task.projectId))
      return { projects: [...groups].map(id => ({ id, title: id })), tasks }
    }
  }
}

async function readCli(bin: string, env: NodeJS.ProcessEnv, args: string[], limit: number, timeout: number, signal: AbortSignal): Promise<RuntimeRow[]> {
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(bin, args, {
      cwd: env.HOME ?? homedir(), env, signal, timeout: timeout * 1000, maxBuffer: maxBytes, windowsHide: true, encoding: 'utf8',
    }, (error, output) => {
      if (error) reject(new TaskSourceError('读取失败，请检查命令行工具、当前连接和读取权限。'))
      else resolve(output)
    })
    child.stdin?.end()
  })
  return stdout.split(/\r?\n/u, limit).filter(Boolean).map((line): RuntimeRow => {
    const parts = line.split('|', 5).map(value => field(value, 512))
    const [group, name, value, detail] = parts
    if (parts.length !== 4 || !group || !name || value === undefined || detail === undefined) {
      throw new TaskSourceError('命令行返回的资源格式异常。')
    }
    return [group, name, value, detail]
  })
}

export function kubernetesSource(env: NodeJS.ProcessEnv, lookup: Lookup): TaskSourceAdapter {
  const context = env.K8S_CONTEXT, namespace = env.K8S_NAMESPACE
  const target = kubernetesTarget(env)
  const run = reader(target, env, ['KUBECONFIG'], target === 'cli' ? lookup('kubectl') : undefined)
  function resource(id: KubernetesResource, label: string, value: string, detail: string, status: (v: string, d: string) => string): SourceCapability {
    const template = '{range .items[*]}{.metadata.namespace}|{.metadata.name}|{.' + value + '}|{.' + detail + '}{"\\n"}{end}'
    const args = ['get', id, '--request-timeout=' + readTimeout(env) + 's', '-o', 'jsonpath=' + template]
    if (context) args.push('--context=' + context)
    if (namespace) args.push('--namespace=' + namespace)
    return {
      id, label, kind: 'ops', groupLabel: '命名空间', itemLabel: label,
      read: run(id, args, (projectId, title, v, d) => ({ projectId, id: label + '/' + title, title, state: status(v, d) })),
    }
  }
  return {
    id: 'k8s', label: 'Kubernetes', description: '查看命名空间内的 Pod、Deployment 和 Service',
    setup: '使用 kubectl 当前连接，可设置 K8S_CONTEXT 和 K8S_NAMESPACE。直连 HTTPS 时请设置 K8S_BASE_URL、K8S_TOKEN 和 K8S_NAMESPACE，可加 K8S_API_PATH 前缀，留空 K8S_CONTEXT。',
    capabilities: [
      resource('pods', 'Pod', 'status.phase', 'status.containerStatuses[*].ready', (phase, ready) => {
        if (!ready) return phase
        const flags = ready.split(' ')
        return phase + ' · 容器就绪 ' + flags.filter(flag => flag === 'true').length + '/' + flags.length
      }),
      resource('deployments', 'Deployment', 'status.readyReplicas', 'spec.replicas', (ready, desired) => '副本就绪 ' + (ready || '0') + '/' + (desired || '1')),
      resource('services', 'Service', 'spec.type', 'spec.ports[*].port', (type, ports) => ports ? type + ' · 端口 ' + ports : type),
    ],
  }
}

export function dockerSource(env: NodeJS.ProcessEnv, lookup: Lookup): TaskSourceAdapter {
  const target = dockerTarget(env)
  const run = reader(target, env, ['DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_HOST', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH'],
    target === 'cli' ? lookup('docker') : undefined)
  return {
    id: 'docker', label: 'Docker', description: '查看容器运行状态和镜像列表',
    setup: '使用 Docker CLI 当前连接，可设置 DOCKER_CONTEXT。连接有访问控制的 HTTPS 代理时请设置 DOCKER_BASE_URL 和 DOCKER_TOKEN，可加 DOCKER_API_PATH 前缀，留空 DOCKER_CONTEXT。',
    capabilities: [
      {
        id: 'containers', label: '容器', kind: 'ops', groupLabel: '镜像', itemLabel: '容器',
        read: run('containers', ['container', 'ls', '--last=' + readLimit(env), '--format', '{{.Image}}|{{.Names}}|{{.ID}}|{{.Status}}'],
          (projectId, title, id, state) => ({ projectId, title, id, state })),
      },
      {
        id: 'images', label: '镜像', kind: 'ops', groupLabel: '仓库', itemLabel: '镜像',
        read: run('images', ['image', 'ls', '--format', '{{.Repository}}|{{.ID}}|{{.Tag}}|{{.Size}}'],
          (projectId, hash, tag, state) => ({ projectId, id: hash + ':' + tag, title: projectId + ':' + tag, state })),
      },
    ],
  }
}
