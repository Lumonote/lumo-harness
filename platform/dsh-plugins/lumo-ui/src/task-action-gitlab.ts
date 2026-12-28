import { actionRequest, type SourceAction } from './task-action-core.ts'
import { apiPrefix, object, serverBase, TaskSourceError } from './task-source-core.ts'
import { validGitlabProject } from './task-source-git.ts'

function validRef(ref: string): boolean {
  return ref.length <= 255 && !ref.includes('..') &&
    ref.split('/').every(s => /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/u.test(s) && !s.endsWith('.') && !s.endsWith('.lock'))
}

function options(env: NodeJS.ProcessEnv) {
  const allowed = env.GITLAB_TRIGGER_REFS?.trim()
  const refs = allowed ? allowed.split(',').map(s => s.trim()) : []
  const ref = env.GITLAB_DEPLOY_REF?.trim(), job = env.GITLAB_DEPLOY_JOB?.trim(), environment = env.GITLAB_ENVIRONMENT?.trim()
  return { refs, ref, job, environment }
}

export function validateGitlabOptions(env: NodeJS.ProcessEnv): void {
  const { refs, ref, job, environment } = options(env)
  if (refs.length > 64 || new Set(refs).size !== refs.length || !refs.every(validRef)) {
    throw new TaskSourceError('请用英文逗号分隔 GitLab 允许触发的分支或标签，最多 64 项，不可重复。')
  }
  if (ref && !validRef(ref)) throw new TaskSourceError('请检查 GitLab 发布分支或标签。')
  if (job && !/^[\p{L}\p{N}_.][\p{L}\p{N} _./:+-]{0,254}$/u.test(job)) throw new TaskSourceError('请检查 GitLab 发布作业名。')
  if (environment && !/^[a-zA-Z0-9_][a-zA-Z0-9_ /-]{0,254}$/u.test(environment)) throw new TaskSourceError('请检查 GitLab 环境名。')
}

function numericId(raw: unknown): string {
  if (typeof raw === 'number' && !Number.isSafeInteger(raw)) return ''
  const value = typeof raw === 'number' || typeof raw === 'string' ? String(raw) : ''
  return /^[1-9]\d{0,18}$/u.test(value) ? value : ''
}

function receipt(data: unknown, type: string): string {
  const id = numericId(object(data)['id'])
  if (!id) throw new TaskSourceError('GitLab 未返回有效编号，提交结果未知，请先到 GitLab 核对。')
  return '已提交 GitLab ' + type + ' #' + id + '，请到 GitLab 核对运行结果。'
}

export function gitlabActions(env: NodeJS.ProcessEnv): SourceAction[] {
  const base = serverBase(env.GITLAB_BASE_URL?.trim() || 'https://gitlab.com')
  const prefix = apiPrefix(env.GITLAB_API_PATH, '/api/v4')
  const project = env.GITLAB_PROJECT?.trim() ?? ''
  const token = (base === 'https://gitlab.com' ? env.GITLAB_TOKEN : env.GITLAB_SELF_HOSTED_TOKEN)?.trim()
  const { refs, ref, job, environment } = options(env)
  const ready = base && prefix !== undefined && token && validGitlabProject(project)
  const api = ready ? base + prefix + '/projects/' + encodeURIComponent(project) : ''
  const headers = { 'PRIVATE-TOKEN': token ?? '' }
  let problem = ready ? '' : '请设置 GitLab 站点、具有 API 权限的访问令牌和 CI 项目。'
  try { validateGitlabOptions(env) } catch (error) {
    problem = error instanceof TaskSourceError ? error.message : '请检查 GitLab 配置。'
  }

  const trigger: SourceAction = {
    id: 'trigger', label: '触发流水线', target: project,
    fields: [{ key: 'ref', label: '分支或标签', required: true, options: problem ? [] : refs }],
    validate(input) {
      if (!input.ref || !refs.includes(input.ref)) throw new TaskSourceError('该分支或标签未获准触发流水线。')
    },
  }
  if (problem || !refs.length) trigger.setup = problem || '请配置允许触发的分支或标签。'
  else trigger.run = async ({ ref }, signal) => receipt(await actionRequest(api + '/pipeline', headers, signal, 'POST', { ref }), '流水线')

  function deployment(rollback: boolean): SourceAction {
    const key = rollback ? 'deploymentId' : 'jobId'
    const action: SourceAction = {
      id: rollback ? 'rollback' : 'release', label: rollback ? '回滚部署' : '发布',
      target: [project, job, !rollback && ref, environment && (rollback ? '环境 ' : '环境由 CI 作业绑定，请核对 ') + environment].filter(Boolean).join(' · '),
      fields: [
        { key, label: rollback ? '历史成功部署 ID' : '手动发布作业 ID', required: true },
        { key: 'sha', label: '目标提交完整 SHA', required: true, hint: rollback ? '将重新运行该历史部署的作业，需保留所用制品。' : '请核对 CI 配置中的受保护分支和作业绑定环境。' },
      ],
      validate(input) {
        if (!numericId(input[key]) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(input.sha ?? '')) {
          throw new TaskSourceError('请填写正确的编号和完整提交 SHA。')
        }
      },
    }
    if (problem || !job || !environment || (!rollback && !ref)) {
      action.setup = problem || (rollback ? '请配置发布作业名和环境。' : '请配置发布作业名、发布分支或标签和环境。')
      return action
    }
    action.run = async (input, signal) => {
      const path = rollback ? '/deployments/' : '/jobs/'
      const result = object(await actionRequest(api + path + input[key], headers, signal, 'GET'))
      const deployJob = rollback ? object(result['deployable']) : result
      const jobId = numericId(deployJob['id'])
      const sha = input.sha!.toLowerCase()
      const commit = object(deployJob['commit'])['id']
      // GitLab REST may omit an unplayed job's environment. Pin name, ref
      // and commit; the protected CI job must bind that environment itself.
      const reported = result['environment']
      const envName = typeof reported === 'string' ? reported : object(reported)['name']
      if (numericId(result['id']) !== input[key] || !jobId || deployJob['name'] !== job || commit !== sha ||
        ((rollback || reported !== undefined) && envName !== environment) ||
        (rollback ? result['status'] !== 'success' || result['sha'] !== sha || deployJob['status'] !== 'success'
          : deployJob['status'] !== 'manual' || deployJob['ref'] !== ref)) {
        throw new TaskSourceError('GitLab 作业、状态、版本或环境与确认目标不符，未执行。')
      }
      const response = await actionRequest(api + '/jobs/' + jobId + (rollback ? '/retry' : '/play'), headers, signal, 'POST')
      return receipt(response, rollback ? '历史部署重试作业' : '发布作业')
    }
    return action
  }
  return [trigger, deployment(false), deployment(true)]
}
