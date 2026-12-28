import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import type { SourceAction } from './task-action-core.ts'
import { checkedServiceId, dockerApi, kubernetesApi, type RuntimeRunner } from './task-action-runtime-api.ts'
import { readTimeout, TaskSourceError, type TaskSourceField } from './task-source-core.ts'
import { dockerTarget, kubernetesTarget } from './task-source-runtime-api.ts'

type Lookup = (bin: string) => string | undefined
type Input = Record<string, string>

function cli(bin: string, env: NodeJS.ProcessEnv, configKey: 'KUBECONFIG' | 'DOCKER_CONFIG') {
  // In particular do not inherit DOCKER_HOST, which could change the target.
  const childEnv: NodeJS.ProcessEnv = {}
  for (const key of ['HOME', 'USERPROFILE', 'SystemRoot', 'PATH', configKey]) {
    if (env[key]) childEnv[key] = env[key]
  }
  return (args: string[], signal: AbortSignal) => new Promise<string>((resolve, reject) => {
    signal.throwIfAborted()
    const child = execFile(bin, args, {
      env: childEnv, cwd: childEnv.HOME ?? homedir(), signal, shell: false, windowsHide: true,
      timeout: readTimeout(env) * 1000, maxBuffer: 64 * 1024, encoding: 'utf8',
    }, (error, output) => {
      if (error) reject(new TaskSourceError('命令执行未确认成功，请先核对目标资源状态和操作权限。'))
      else resolve(output.trim())
    })
    child.stdin?.end()
  })
}

function actions(k8s: boolean, target: string, runner: RuntimeRunner | undefined, max: string | undefined): SourceAction[] {
  const limit = !max ? 100 : /^(?:[1-9]\d{0,3}|10000)$/u.test(max) ? Number(max) : 0
  const labels = k8s
    ? { start: '启动 Deployment（0 → 1 副本）', stop: '停止 Deployment（缩至 0 副本）', restart: '滚动重启 Deployment', scale: '扩缩 Deployment' }
    : { start: '启动容器', stop: '停止容器', restart: '重启容器', scale: '扩缩 Swarm 服务' }
  return (['start', 'stop', 'restart', 'scale'] as const).map(id => {
    const scaling = id === 'scale'
    const label = k8s ? 'Deployment 名称' : scaling ? 'Swarm 服务名称或完整 ID' : '容器名称或 ID'
    const fields: TaskSourceField[] = [{ key: 'name', label, required: true }]
    if (scaling) fields.push({ key: 'replicas', label: '期望副本数', placeholder: limit ? '1 到 ' + limit : '请检查副本上限', required: true })
    const validate = (input: Input) => {
      const name = input.name || ''
      const valid = k8s ? name.length <= 253 && name.split('.').every(part => /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/u.test(part))
        : /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/u.test(name)
      if (!valid) throw new TaskSourceError('请检查' + label + '。')
      if (scaling && (!/^[1-9]\d{0,4}$/u.test(input.replicas || '') || Number(input.replicas) > limit)) {
        throw new TaskSourceError('副本数必须为 1 到 ' + limit + ' 的整数。')
      }
    }
    const setup = scaling && !limit ? '副本上限必须为 1 到 10000 的整数。' : !runner
      ? (k8s ? '请指定有效的命名空间，并明确配置 kubectl 上下文或 HTTPS 连接。' : '请明确配置 Docker 上下文或 HTTPS 连接。') : ''
    return {
      id, label: labels[id], target, fields, validate, ...(setup && { setup }),
      run: runner && !setup ? async (input, signal) => {
        validate(input)
        signal.throwIfAborted()
        await runner(id, input.name!, scaling ? Number(input.replicas) : id === 'start' ? 1 : 0, signal)
        return '已提交「' + labels[id] + '」请求，请刷新资源确认实际状态。'
      } : undefined,
    }
  })
}

export function kubernetesActions(env: NodeJS.ProcessEnv, lookup: Lookup): SourceAction[] {
  const connection = kubernetesTarget(env), context = env.K8S_CONTEXT, namespace = env.K8S_NAMESPACE
  let runner: RuntimeRunner | undefined
  if (connection === 'cli' && context && namespace) {
    const bin = lookup('kubectl')
    if (bin) {
      const call = cli(bin, env, 'KUBECONFIG')
      const scope = ['--context=' + context, '--namespace=' + namespace, '--request-timeout=' + readTimeout(env) + 's']
      runner = async (operation, name, replicas, signal) => {
        const resource = 'deployment/' + name
        const args = operation === 'restart' ? ['rollout', 'restart', resource] :
          ['scale', resource, '--replicas=' + replicas, ...(operation === 'start' ? ['--current-replicas=0'] : [])]
        await call([...args, ...scope], signal)
      }
    }
  } else if (typeof connection === 'function') runner = kubernetesApi(env)
  const target = !connection ? '' : [context ? '上下文 ' + context : '', namespace ? '命名空间 ' + namespace : ''].filter(Boolean).join(' · ')
  return actions(true, target, runner, env.K8S_MAX_REPLICAS)
}

export function dockerActions(env: NodeJS.ProcessEnv, lookup: Lookup): SourceAction[] {
  const connection = dockerTarget(env), context = env.DOCKER_CONTEXT
  let runner: RuntimeRunner | undefined
  if (connection === 'cli' && context) {
    const bin = lookup('docker')
    if (bin) {
      const call = cli(bin, env, 'DOCKER_CONFIG')
      const scope = '--context=' + context
      runner = async (operation, name, replicas, signal) => {
        if (operation === 'scale') {
          const output = await call([scope, 'service', 'inspect', '--format', '{{if .Spec.Mode.Replicated}}{{.ID}}|{{.Spec.Name}}{{end}}', name], signal)
          if (!output) throw new TaskSourceError('仅支持扩缩 Swarm replicated 模式的服务。')
          const [id, actualName] = output.split('|')
          const service = checkedServiceId(id, actualName, name)
          await call([scope, 'service', 'scale', '--detach=true', service + '=' + replicas], signal)
        } else await call([scope, 'container', operation, name], signal)
      }
    }
  } else if (typeof connection === 'function') runner = dockerApi(env)
  return actions(false, connection && context ? '上下文 ' + context : '', runner, env.DOCKER_MAX_REPLICAS)
}
