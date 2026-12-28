import type { SourceAction } from './task-action-core.ts'
import { gitlabActions, validateGitlabOptions } from './task-action-gitlab.ts'
import { dockerActions, kubernetesActions } from './task-action-runtime.ts'
import { zadigActions, validateZadigOptions } from './task-action-zadig.ts'
import { zentaoActions } from './task-action-zentao.ts'
import { apiPrefix, serverBase, TaskSourceError, type TaskSourceAdapter, type TaskSourceField } from './task-source-core.ts'
import { githubSource, gitlabSource, validGitlabProject } from './task-source-git.ts'
import { jiraSource, linearSource } from './task-source-issues.ts'
import { dockerSource, kubernetesSource, validRuntimeOptions } from './task-source-runtime.ts'
import { zadigSource } from './task-source-zadig.ts'
import { zentaoSource } from './task-source-zentao.ts'

export type Lookup = (bin: string) => string | undefined
export type Values = Record<string, string>
export interface Provider {
  id: string
  create(env: NodeJS.ProcessEnv, lookup: Lookup): TaskSourceAdapter
  actions?(env: NodeJS.ProcessEnv, lookup: Lookup): SourceAction[]
  fields: TaskSourceField[]
  environment(values: Values): NodeJS.ProcessEnv
}

function endpoint(placeholder: string, path: string, required = true): TaskSourceField[] {
  return [
    { key: 'baseUrl', label: 'HTTPS 服务地址', placeholder, required, hint: required ? '可包含端口和部署子目录。' : '留空使用本机 CLI。填写地址后需提供令牌并清空上下文。' },
    { key: 'apiPath', label: 'API 路径前缀', placeholder: path, hint: '留空使用默认值，填 / 表示根路径。' },
    { key: 'token', label: '访问令牌', secret: true, required },
  ]
}

const replicaField = { key: 'maxReplicas', label: '扩缩容副本上限', placeholder: '默认 100，可填 1 到 10000' }

const runtime = (prefix: 'K8S' | 'DOCKER', v: Values) => {
  if (v.maxReplicas && !/^(?:[1-9]\d{0,3}|10000)$/u.test(v.maxReplicas)) throw new TaskSourceError('副本上限应为 1 到 10000 的整数。')
  const options: NodeJS.ProcessEnv = {
    [prefix + '_MAX_REPLICAS']: v.maxReplicas,
    [prefix + '_BASE_URL']: v.baseUrl, [prefix + '_API_PATH']: v.apiPath, [prefix + '_TOKEN']: v.token,
    [prefix + '_CONTEXT']: v.context,
    ...(prefix === 'K8S' && { K8S_NAMESPACE: v.namespace }),
  }
  if (!validRuntimeOptions(options)) throw new TaskSourceError('请检查上下文或 HTTPS 配置。直连需令牌，Kubernetes 直连还需命名空间，不能同时指定上下文。')
  return options
}

// Each profile builds an isolated environment. Browser input cannot select
// arbitrary process variables, local config files or executable paths.
export const providers: Provider[] = [
  {
    id: 'github', create: githubSource, fields: endpoint('https://github.com', '企业版默认 /api/v3'),
    environment: v => ({
      GITHUB_BASE_URL: v.baseUrl, GITHUB_API_PATH: v.apiPath,
      [v.baseUrl === 'https://github.com' ? 'GITHUB_TOKEN' : 'GH_ENTERPRISE_TOKEN']: v.token,
    }),
  },
  {
    id: 'gitlab', create: gitlabSource, actions: gitlabActions, fields: [
      ...endpoint('https://gitlab.example.com', '/api/v4'),
      { key: 'project', label: 'CI 项目', placeholder: '123 或 team/app', hint: '流水线、发布与回滚均限定在此项目内。' },
      { key: 'triggerRefs', label: '允许触发的分支或标签', placeholder: 'main,develop', hint: '用英文逗号分隔。仅添加不会绕过发布审批的分支或标签。' },
      { key: 'deployJob', label: '部署作业名', placeholder: 'deploy-staging' },
      { key: 'deployRef', label: '发布分支或标签', placeholder: 'main' },
      { key: 'environment', label: '部署环境', placeholder: 'staging', hint: '须与受保护的手动部署作业绑定的环境一致。' },
    ],
    environment(v) {
      if (v.project && !validGitlabProject(v.project)) throw new TaskSourceError('GitLab 项目应为编号或组/项目路径。')
      const options = {
        GITLAB_TRIGGER_REFS: v.triggerRefs, GITLAB_DEPLOY_JOB: v.deployJob, GITLAB_DEPLOY_REF: v.deployRef, GITLAB_ENVIRONMENT: v.environment,
        GITLAB_BASE_URL: v.baseUrl, GITLAB_API_PATH: v.apiPath, GITLAB_PROJECT: v.project,
        [v.baseUrl === 'https://gitlab.com' ? 'GITLAB_TOKEN' : 'GITLAB_SELF_HOSTED_TOKEN']: v.token,
      }
      validateGitlabOptions(options)
      return options
    },
  },
  {
    id: 'linear', create: linearSource, fields: endpoint('https://api.linear.app', '/graphql'),
    environment: v => ({
      LINEAR_BASE_URL: v.baseUrl, LINEAR_API_PATH: v.apiPath,
      [v.baseUrl === 'https://api.linear.app' ? 'LINEAR_API_KEY' : 'LINEAR_SERVER_API_KEY']: v.token,
    }),
  },
  {
    id: 'jira', create: jiraSource, fields: [
      ...endpoint('https://team.atlassian.net', 'Cloud 默认 /rest/api/3，自托管默认 /rest/api/2'),
      { key: 'email', label: 'Jira Cloud 邮箱', hint: 'Cloud 使用邮箱和 API Token，自托管使用个人访问令牌。' },
    ],
    environment(v) {
      const cloud = /(?:^|\.)atlassian\.net\.?$/iu.test(new URL(v.baseUrl!).hostname)
      if (cloud && !v.email) throw new TaskSourceError('Jira Cloud 需填写邮箱。')
      return { JIRA_BASE_URL: v.baseUrl, JIRA_API_PATH: v.apiPath, JIRA_EMAIL: v.email,
        [cloud ? 'JIRA_API_TOKEN' : 'JIRA_PERSONAL_ACCESS_TOKEN']: v.token }
    },
  },
  {
    id: 'zentao', create: zentaoSource, actions: zentaoActions, fields: [
      ...endpoint('https://pm.example.com/zentao', '默认 /api.php/版本'),
      { key: 'version', label: 'API 版本', placeholder: '默认 v2', options: ['v2', 'v1'] },
      { key: 'executionId', label: '执行 ID', hint: '读取和变更任务均需执行 ID。' },
      { key: 'productId', label: '产品 ID', hint: '读取缺陷和需求需填写产品 ID。两个 ID 至少填写一项。' },
    ],
    environment(v) {
      if (!(v.executionId || v.productId) || [v.executionId, v.productId].some(s => s && !/^[1-9]\d{0,15}$/u.test(s))) {
        throw new TaskSourceError('请填写执行 ID 或产品 ID，编号须为正整数。')
      }
      return { ZENTAO_BASE_URL: v.baseUrl, ZENTAO_API_PATH: v.apiPath, ZENTAO_API_VERSION: v.version,
        ZENTAO_TOKEN: v.token, ZENTAO_EXECUTION_ID: v.executionId, ZENTAO_PRODUCT_ID: v.productId }
    },
  },
  {
    id: 'zadig', create: zadigSource, actions: zadigActions, fields: [
      ...endpoint('https://zadig.example.com', '/openapi'),
      { key: 'project', label: '项目标识', required: true },
      { key: 'workflow', label: '流水线工作流标识', hint: '用于读取执行记录或触发流水线。' },
      { key: 'releaseWorkflow', label: '发布工作流标识' },
      { key: 'rollbackWorkflow', label: '回滚工作流标识', hint: '请分别配置三条独立的工作流。' },
      { key: 'environment', label: '目标环境', placeholder: 'staging' },
      { key: 'environmentParam', label: '环境参数名', placeholder: 'ENVIRONMENT' },
      { key: 'versionParam', label: '版本参数名', placeholder: 'VERSION' },
    ],
    environment(v) {
      if ([v.project, v.workflow].some(s => s && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(s))) {
        throw new TaskSourceError('请检查 Zadig 项目和工作流标识。')
      }
      const options = { ZADIG_BASE_URL: v.baseUrl, ZADIG_API_PATH: v.apiPath, ZADIG_TOKEN: v.token, ZADIG_PROJECT: v.project,
        ZADIG_WORKFLOW: v.workflow, ZADIG_RELEASE_WORKFLOW: v.releaseWorkflow, ZADIG_ROLLBACK_WORKFLOW: v.rollbackWorkflow,
        ZADIG_ENVIRONMENT: v.environment, ZADIG_ENVIRONMENT_PARAM: v.environmentParam, ZADIG_VERSION_PARAM: v.versionParam }
      validateZadigOptions(options)
      return options
    },
  },
  {
    id: 'k8s', create: kubernetesSource, actions: kubernetesActions, fields: [
      { key: 'context', label: 'kubectl 上下文', placeholder: '默认使用当前上下文' },
      { key: 'namespace', label: '命名空间', hint: '直连和变更操作均需填写，CLI 变更还要指定上下文。' },
      replicaField,
      ...endpoint('https://cluster.example.com:6443', '默认 /，自动追加 /api 或 /apis', false),
    ],
    environment: v => runtime('K8S', v),
  },
  {
    id: 'docker', create: dockerSource, actions: dockerActions, fields: [
      { key: 'context', label: 'Docker 上下文', placeholder: 'CLI 变更时必填' },
      replicaField,
      ...endpoint('https://docker-proxy.example.com', '默认 /，可指定版本如 /v1.45', false),
    ],
    environment: v => runtime('DOCKER', v),
  },
]

export function profileFields(provider: Provider): TaskSourceField[] {
  return [...provider.fields,
    { key: 'limit', label: '每次最多显示', placeholder: '默认 50 条，可填 1 到 50' },
    { key: 'timeout', label: '请求超时（秒）', placeholder: '默认 15 秒，可填 1 到 60' },
  ]
}

export function profileValues(provider: Provider, input: Record<string, unknown>, previous?: Values): Values {
  const fields = profileFields(provider)
  const values: Values = {}
  if (Object.keys(input).some(key => !fields.some(f => f.key === key))) throw new TaskSourceError('含有此来源不支持的配置。')
  for (const field of fields) {
    const raw = input[field.key]
    if (raw === undefined) continue
    if (typeof raw !== 'string' || raw.length > (field.secret ? 8192 : 1024) || /[\x00-\x1f\x7f]/u.test(raw)) {
      throw new TaskSourceError('请检查「' + field.label + '」的格式。')
    }
    const value = raw.trim()
    if (field.options && value && !field.options.includes(value)) throw new TaskSourceError('请检查「' + field.label + '」选项。')
    if (value) values[field.key] = value
  }
  if (values.baseUrl) {
    const base = serverBase(values.baseUrl)
    if (!base) throw new TaskSourceError('请使用有效的 HTTPS 服务地址，不含账号、查询参数、片段或本机回环地址。')
    values.baseUrl = base
  }
  if (values.apiPath && apiPrefix(values.apiPath, '') === undefined) throw new TaskSourceError('API 路径需以 / 开头，不能包含域名、路径跳转或参数。')
  if (values.baseUrl && previous?.token && !values.token) {
    if (['baseUrl', 'apiPath', 'version', 'email'].some(k => values[k] !== previous[k])) throw new TaskSourceError('服务地址、API 或账号有变化，请重新填写访问令牌。')
    values.token = previous.token
  }
  for (const field of fields) {
    if (field.required && !values[field.key]) throw new TaskSourceError('请填写「' + field.label + '」。')
  }
  if (values.limit && !/^(?:[1-9]|[1-4]\d|50)$/u.test(values.limit)) throw new TaskSourceError('显示数量应为 1 到 50 的整数。')
  if (values.timeout && !/^(?:[1-9]|[1-5]\d|60)$/u.test(values.timeout)) throw new TaskSourceError('请求超时应为 1 到 60 秒的整数。')
  const adapter = provider.create(provider.environment(values), bin => bin)
  if (!adapter.capabilities.some(c => c.read)) throw new TaskSourceError('配置不完整。' + adapter.setup)
  return values
}
