import { expect, it } from 'vitest'
import { taskSources, TaskSourceError, type TaskSource } from '../src/task-sources.ts'
import { chatCatalog, resolveIntent } from '../src/task-source-intent.ts'
import type { SourceProfile } from '../src/task-source-profiles.ts'

const endpoint = { baseUrl: 'https://internal.example.test', token: 'token-private' }
function cluster(label: string, namespace: string, allowed = true): SourceProfile {
  return {
    id: 'instance-' + namespace, provider: 'k8s', label, values: { ...endpoint, namespace },
    permissions: { reads: ['pods', 'deployments'], actions: allowed ? ['restart', 'scale'] : [], roles: ['operator'] },
  }
}
const profiles: SourceProfile[] = [
  cluster('试验集群', 'staging'), cluster('生产集群', 'prod', false),
  { id: 'instance-team', provider: 'gitlab', label: '公司代码库',
    values: { ...endpoint, project: 'team/app', triggerRefs: 'main,dev' },
    permissions: { reads: ['jobs', 'pipelines'], actions: ['trigger'], roles: [] } },
  { id: 'instance-ci', provider: 'zadig', label: '公司 CI', values: { ...endpoint, project: 'app', workflow: 'build' },
    permissions: { reads: ['workflows', 'runs'], actions: ['trigger'], roles: [] } },
  { id: 'instance-pm', provider: 'zentao', label: '项目跟踪', values: { ...endpoint, executionId: '7', productId: '9' },
    permissions: { reads: ['tasks', 'bugs', 'stories'], actions: ['assign-task'], roles: [] } },
  { id: 'instance-docker', provider: 'docker', label: '容器引擎', values: endpoint,
    permissions: { reads: ['containers', 'images'], actions: ['restart'], roles: [] } },
]
const sources = taskSources({ JIRA_BASE_URL: 'https://jira.example.test', JIRA_PERSONAL_ACCESS_TOKEN: 'jira-private' },
  () => undefined, profiles, true, ['operator']).sources
const previous = { provider: 'k8s', instance: 'instance-staging' }

it('projects a safe and actionable inventory without credentials, host details, profiles or permission lists', () => {
  const catalog = chatCatalog(sources)
  expect(JSON.stringify(catalog)).not.toMatch(/https?:|private|secret|profile|operator|namespace.*token/iu)
  expect(catalog.find(item => item.instance === 'instance-prod')).toMatchObject({
    provider: 'k8s', scope: { namespace: 'prod' }, actions: [], capabilities: [{ id: 'pods' }, { id: 'deployments' }],
  })
  expect(catalog.find(item => item.instance === 'instance-team')).toMatchObject({
    scope: { project: 'team/app' }, actions: [{ id: 'trigger', fields: [{ key: 'ref', required: true, options: ['main', 'dev'] }] }],
  })
  expect(catalog.some(s => s.instance === 'gitlab')).toBe(false)
})

it.each([
  ['看看禅道的缺陷', 'instance-pm', 'bugs'], ['查看需求', 'instance-pm', 'stories'],
  ['GitLab 最新流水线', 'instance-team', 'pipelines'], ['公司 CI 执行记录', 'instance-ci', 'runs'],
  ['列出 Docker 容器', 'instance-docker', 'containers'], ['list Kubernetes Pods in staging', 'instance-staging', 'pods'],
  ['生产集群有哪些 Deployment', 'instance-prod', 'deployments'], ['Jira 我的工单', 'jira', 'issues'],
])('routes a read for %s', (query, instance, id) => {
  expect(resolveIntent(sources, { query })).toMatchObject({ source: { id: instance }, kind: 'read', id })
})

it('prefers explicit selectors to the previous successful instance, and uses context only when compatible', () => {
  expect(resolveIntent(sources, { provider: 'Kubernetes', instance: '试验集群', action: 'scale' }))
    .toMatchObject({ source: { id: previous.instance }, kind: 'write', id: 'scale' })
  expect(resolveIntent(sources, { action: 'restart' }, previous).source.id).toBe(previous.instance)
  expect(resolveIntent(sources, { action: 'restart', query: '重启 Docker 容器' }, previous).source.id).toBe('instance-docker')
  expect(resolveIntent(sources, { action: 'restart', query: '重启容器' }, previous).source.id).toBe('instance-docker')
  expect(resolveIntent(sources, { action: 'trigger', provider: 'gitlab' }, previous).source.id).toBe('instance-team')
  expect(resolveIntent(sources, { action: 'assign-task', provider: '禅道' }, previous).source.id).toBe('instance-pm')
  expect(resolveIntent(sources, { capability: 'pods', instance: 'instance-prod' }, previous).source.id).toBe('instance-prod')
  expect(() => resolveIntent(sources, { action: 'restart' }, { ...previous, instance: 'instance-removed' })).toThrow(/上次/u)
})

it('never falls through from a denied, unconfigured, missing or ambiguous destination to a writable one', () => {
  expect(() => resolveIntent(sources, { action: 'restart', provider: 'k8s' })).toThrow(/试验集群.*生产集群/u)
  expect(() => resolveIntent(sources, { action: 'trigger' })).toThrow(/公司代码库.*公司 CI/u)
  expect(() => resolveIntent(sources, { action: 'restart', query: '重启生产集群' }, previous)).toThrow(/未授权/u)
  expect(() => resolveIntent(sources, { action: 'restart', instance: '生产集群' }, previous)).toThrow(/未授权/u)
  expect(() => resolveIntent(sources, { action: 'restart', instance: 'k8s' }, previous)).toThrow(/未授权/u)
  expect(() => resolveIntent(sources, { capability: 'services', instance: previous.instance })).toThrow(/未授权/u)
  const duplicate: TaskSource[] = sources.map(s => s.id === 'instance-prod' ? { ...s, label: '试验集群' } : s)
  expect(() => resolveIntent(duplicate, { instance: '试验集群', action: 'restart' }, previous)).toThrow(/不唯一/u)
})

it('refuses incomplete, unknown, mixed or conflicting intent and never infers a mutation from prose alone', () => {
  for (const hint of [
    {}, { action: 'restart', query: '在生产环境重启' }, { action: 'restart', query: '只查看测试环境状态' },
    { action: 'restart', query: '别用试验集群' }, { action: 'restart', query: '重启试验集群', provider: 'docker' },
    { provider: 'unknown', action: 'restart' }, { instance: 'unknown', action: 'restart' },
    { provider: 'k8s', instance: 'instance-docker', action: 'restart' },
    { capability: 'pods', action: 'restart' }, { capability: 'secrets' }, { action: 'exec' },
    { query: '重启试验集群' }, { action: 'restart', query: '不要重启试验集群' },
    { action: 'restart', query: '停止试验集群' }, { action: 'restart', instance: '试验集群', query: '重启生产集群' },
    { action: 'restart', instance: 'instance-staging', query: '重启生产环境的服务' },
    { action: 'restart', provider: 'k8s', query: '重启 Docker 容器' }, { query: '查 K8s 和 Docker' },
    { action: 'restart', query: '重启试验集群和生产集群' }, { query: '过去的禅道任务和缺陷' },
  ]) expect(() => resolveIntent(sources, hint, previous)).toThrow(TaskSourceError)
})

it('does not mistake staging for a release request or select a branch from a partial project key', () => {
  expect(resolveIntent(sources, { action: 'restart', query: '重启预发布环境' }, previous).source.id).toBe(previous.instance)
  expect(resolveIntent(sources, { action: 'trigger', query: '触发 team/app 流水线' }).source.id).toBe('instance-team')
})
