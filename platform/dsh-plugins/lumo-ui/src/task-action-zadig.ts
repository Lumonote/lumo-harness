import { actionRequest, type SourceAction } from './task-action-core.ts'
import { apiPrefix, object, serverBase, TaskSourceError } from './task-source-core.ts'

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u
const variable = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/u

function options(env: NodeJS.ProcessEnv) {
  return {
    workflows: {
      trigger: env.ZADIG_WORKFLOW?.trim(), release: env.ZADIG_RELEASE_WORKFLOW?.trim(), rollback: env.ZADIG_ROLLBACK_WORKFLOW?.trim(),
    },
    environment: env.ZADIG_ENVIRONMENT?.trim(),
    envKey: env.ZADIG_ENVIRONMENT_PARAM?.trim() || 'ENVIRONMENT',
    versionKey: env.ZADIG_VERSION_PARAM?.trim() || 'VERSION',
  }
}

export function validateZadigOptions(env: NodeJS.ProcessEnv): void {
  const { workflows, environment, envKey, versionKey } = options(env)
  const keys = Object.values(workflows).filter((value): value is string => !!value)
  if (!keys.every(key => identifier.test(key)) || new Set(keys).size !== keys.length) {
    throw new TaskSourceError('请为触发、发布和回滚分别配置有效且互不重复的 Zadig 工作流标识。')
  }
  if (environment && !identifier.test(environment)) throw new TaskSourceError('请检查 Zadig 环境标识。')
  if (!variable.test(envKey) || !variable.test(versionKey) || envKey === versionKey) {
    throw new TaskSourceError('Zadig 环境和版本参数名需为两个不同的变量名。')
  }
}

export function zadigActions(env: NodeJS.ProcessEnv): SourceAction[] {
  const base = serverBase(env.ZADIG_BASE_URL), prefix = apiPrefix(env.ZADIG_API_PATH, '/openapi')
  const project = env.ZADIG_PROJECT?.trim() ?? '', token = env.ZADIG_TOKEN?.trim()
  const { workflows, environment, envKey, versionKey } = options(env)
  let problem = ''
  try { validateZadigOptions(env) } catch (error) {
    problem = error instanceof TaskSourceError ? error.message : '请检查 Zadig 配置。'
  }

  function workflowAction(id: keyof typeof workflows, label: string): SourceAction {
    const workflow = workflows[id], deploy = id !== 'trigger'
    const action: SourceAction = {
      id, label, target: [project, workflow, deploy && environment].filter(Boolean).join(' · '),
      fields: deploy ? [{ key: 'version', label: id === 'rollback' ? '回滚目标版本' : '发布版本', required: true,
        hint: '由指定的工作流处理环境和版本，请核对版本对应的制品。' }] : [],
      validate(input) {
        if (deploy && !/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,127}$/u.test(input.version ?? '')) {
          throw new TaskSourceError('请填写有效的版本标识，如 v1.2.3。')
        }
      },
    }
    if (problem || !base || prefix === undefined || !token || !identifier.test(project) || !workflow || (deploy && !environment)) {
      action.setup = problem || ('请配置 Zadig 站点、令牌、项目和' + (deploy ? label + '工作流标识及环境。' : '流水线工作流标识。'))
      return action
    }
    action.run = async (input, signal) => {
      // The workflow owns the actual jobs. Do not accept caller-supplied
      // scripts, job inputs, credentials or additional global parameters.
      const parameters = deploy ? [
        { name: envKey, type: 'string', value: environment },
        { name: versionKey, type: 'string', value: input.version },
      ] : []
      const data = object(await actionRequest(base + prefix + '/workflows/custom/task', { Authorization: 'Bearer ' + token }, signal, 'POST', {
        project_key: project, workflow_key: workflow, inputs: [], parameters,
      }))
      if (data['type'] === 'error') throw new TaskSourceError('Zadig 拒绝了请求，请核对工作流参数和执行权限。')
      const task = data['task_id']
      if (typeof task !== 'number' || !Number.isSafeInteger(task) || task < 1 ||
        (data['project_name'] !== undefined && data['project_name'] !== project)) {
        throw new TaskSourceError('Zadig 提交结果未知，请先到工作流页面核对。')
      }
      return '已触发 Zadig 工作流 ' + workflow + ' #' + task + '，请到 Zadig 核对执行结果。'
    }
    return action
  }
  return [workflowAction('trigger', '触发流水线'), workflowAction('release', '发布'), workflowAction('rollback', '回滚')]
}
