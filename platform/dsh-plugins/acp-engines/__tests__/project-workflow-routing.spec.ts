import { describe, expect, it } from 'vitest'
import { parsePlannerReply, plannerPrompt, routeProjectTasks, type ProjectRoutingRole } from '../src/project-workflow-planner.ts'
import type { ProjectTaskInput } from '../src/project-workflow-model.ts'

const role = (id: string, ...capabilities: string[]): ProjectRoutingRole => ({ id, name: id, instruction: '按约定完成项目', engineId: 'shared', capabilities })
const task = (id: string, ...capabilities: string[]): ProjectTaskInput => ({ id, title: id, instruction: '完成实现', dependsOn: [], acceptanceCriteria: ['验证结果'], capabilities })
const reviewer = role('reviewer', 'review')
const probes = [{ id: 'shared', available: true }]

describe('project team routing', () => {
  it('balances flexible assignments around later pinned and specialist tasks without changing order', () => {
    const roles = [role('a', 'frontend', 'backend'), role('b', 'frontend'), reviewer]
    const page = task('page', 'frontend'), manual = { ...task('manual', 'frontend'), roleId: 'a' }
    const pinned = routeProjectTasks([page, manual], roles, probes)
    expect(pinned.tasks.map(t => [t.id, t.roleId, t.assignment])).toEqual([['page', 'b', 'auto'], ['manual', 'a', 'manual']])
    const specialized = routeProjectTasks([page, task('api', 'backend')], roles, probes)
    expect(specialized.tasks.map(t => [t.id, t.roleId])).toEqual([['page', 'b'], ['api', 'a']])
  })

  it('counts agent aliases once for load and reserves all aliases of an independent reviewer', () => {
    const roles = [{ ...role('a', 'frontend'), agentId: 'alice' }, { ...role('b', 'frontend'), agentId: 'alice' }, role('c', 'frontend'), reviewer]
    const tasks = [task('one', 'frontend'), task('two', 'frontend')]
    expect(routeProjectTasks(tasks, roles, probes).tasks.map(t => t.roleId)).toEqual(['a', 'c'])
    expect(routeProjectTasks(tasks, roles, probes, 'a').tasks.map(t => t.roleId)).toEqual(['c', 'c'])
    expect(() => routeProjectTasks([{ ...tasks[0]!, roleId: 'b' }], roles, probes, 'a')).toThrow('不能同时承担')
    expect(() => routeProjectTasks(tasks, roles.slice(0, 2), probes)).toThrow('独立评审')
  })

  it('preserves specialist coverage when assigning an automatic reviewer', () => {
    const roles = [role('a', 'review', 'backend'), role('b', 'review', 'frontend', 'testing'), role('c', 'frontend', 'testing')]
    const tasks = [task('api', 'backend'), task('ui', 'frontend'), task('qa', 'testing')]
    const selected = routeProjectTasks(tasks, roles, probes)
    expect(selected.reviewerId).toBe('b')
    expect(selected.tasks.map(t => t.roleId)).toEqual(['a', 'c', 'c'])
  })

  it('requires declared adapter support for automatic, pinned and reviewer roles', () => {
    const roles: ProjectRoutingRole[] = [{ ...role('a', 'backend'), requiredAdapterCapabilities: ['mcp'] }, role('b', 'backend'), reviewer]
    const api = task('api', 'backend')
    expect(routeProjectTasks([api], roles, probes).tasks[0]?.roleId).toBe('b')
    expect(() => routeProjectTasks([{ ...api, roleId: 'a' }], roles, probes)).toThrow('MCP 工具')
    expect(() => routeProjectTasks([api], roles, probes, 'a')).toThrow('独立评审')
    expect(routeProjectTasks([api], roles, [{ ...probes[0]!, adapterCapabilities: { mcp: true } }]).tasks[0]?.roleId).toBe('a')
  })
})

describe('multi-repository coordinator suggestions', () => {
  const page = task('page', 'frontend')
  const api = { ...task('api', 'backend'), repositoryId: 'services', dependsOn: ['page'] }
  it('lists permitted repositories and reserves the selected reviewer in the planning prompt', () => {
    const roles = [role('worker', 'frontend'), reviewer, { ...role('alias', 'frontend'), agentId: 'reviewer' }]
    const prompt = plannerPrompt('完成开发', roles, [page, api], ['main', 'services'], 'reviewer')
    expect(prompt).toContain('["main","services"]')
    expect(prompt).toContain('["reviewer","alias"]')
    expect(() => plannerPrompt('完成开发', roles, [page, api])).toThrow('仓库')
  })

  it('normalizes explicit main and keeps validated cross-repository dependencies', () => {
    const reply = JSON.stringify({ tasks: [{ ...page, repositoryId: 'main' }, api] })
    expect(parsePlannerReply(reply, undefined, ['services'])).toEqual([page, api])
    expect(() => parsePlannerReply(reply)).toThrow('未选择的仓库')
    expect(() => parsePlannerReply(reply, undefined, ['service'])).toThrow('未选择的仓库')
    expect(() => parsePlannerReply(reply, undefined, ['../private'])).toThrow('标识无效')
    expect(() => parsePlannerReply(JSON.stringify({ tasks: [{ ...page, repositoryId: 'main', command: 'x' }] }))).toThrow('字段')
  })
})
