import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { capabilityList, PROJECT_CAPABILITIES } from '../src/project-workflow-model.ts'
import { RoleRooms } from '../src/role-rooms.ts'
import { RoleRoomStore } from '../src/role-room-store.ts'
import { roomPrompt } from '../src/role-room-model.ts'
import { ROLE_TEMPLATES } from '../src/role-templates.ts'
import { modelEngine, modelScope as scope } from './fixtures/model-engine.ts'

const cleanups: Array<() => void> = []
afterEach(() => { cleanups.splice(0).reverse().forEach(fn => fn()); vi.restoreAllMocks() })
const fixture = () => {
  const f = modelEngine(), file = join(f.dir, 'roles.json'), store = new RoleRoomStore(file), rooms = new RoleRooms(f.host, store)
  cleanups.push(f.cleanup, () => rooms.dispose())
  const agent = rooms.saveAgent({ id: 'worker', name: '开发', engineId: 'test', modelId: 'large', instruction: '先定位根因，再验证改动。', capabilities: ['backend', '数据分析'] }, scope)
  rooms.create({ id: 'team', name: '团队', cwd: f.dir, coordinatorId: 'reviewer', roles: [
    { ...agent, agentId: agent.id }, { id: 'reviewer', name: '评审', engineId: 'test', instruction: '独立核对证据。', capabilities: ['review'] },
  ] }, scope)
  return { ...f, rooms, store, file, agent }
}

describe('editable role responsibilities and capabilities', () => {
  it('keeps every reusable template concise and valid for the real role store', () => {
    const f = modelEngine(), store = new RoleRoomStore()
    cleanups.push(f.cleanup)
    for (const template of ROLE_TEMPLATES) {
      expect(template.instruction.length).toBeLessThanOrEqual(200)
      expect(store.saveAgent({ ...template, engineId: 'test' }, scope)).toMatchObject(template)
    }
  })
  it('accepts bounded custom names and normalizes standard labels without duplicates', () => {
    expect(capabilityList([...PROJECT_CAPABILITIES, '数据分析', 'CI/CD'])).toEqual([...PROJECT_CAPABILITIES, '数据分析', 'CI/CD'])
    expect(capabilityList([' 前端 ', 'BACKEND', 'Cafe\u0301'])).toEqual(['frontend', 'backend', 'Café'])
    expect(() => capabilityList(['frontend', '前端'])).toThrow('重复')
  })

  it.each([[''], ['x'.repeat(33)], ['a\nb'], ['<script>'], [42], Array.from({ length: 17 }, (_, i) => `cap-${i}`)])('rejects invalid custom capabilities %j', values => {
    expect(() => capabilityList(values)).toThrow('能力')
  })

  it('persists custom capabilities and edits a group snapshot without replacing its saved Agent or session', async () => {
    const f = fixture(), connected = await f.rooms.connectRole('team', 'worker', scope), sessionId = connected.roles[0]!.sessionId
    const instruction = '核对原始数据与边界条件；交付可复现结果和证据出处。'
    const result = await f.rooms.workflow('team', { action: 'roles', roles: connected.roles.map(role => ({ id: role.id, instruction: role.id === 'worker' ? instruction : role.instruction, capabilities: role.id === 'worker' ? ['数据分析'] : role.capabilities })) }, scope)
    expect(result.roles[0]).toMatchObject({ id: 'worker', agentId: 'worker', engineId: 'test', modelId: 'large', sessionId, instruction, capabilities: ['数据分析'] })
    const restored = new RoleRoomStore(f.file)
    expect(restored.get('team')!.roles).toEqual(result.roles)
    expect(restored.listAgents(scope)).toEqual([f.agent])
    const turn = { id: 'turn', text: '分析', mode: 'direct' as const, targetRoleId: 'worker', state: 'pending' as const, createdAt: new Date().toISOString(), steps: [] }
    expect(roomPrompt(result, turn, { roleId: 'worker', purpose: 'reply', state: 'pending', text: '' })).toContain(instruction)
  })

  it('validates every role before publishing any edit and preserves the snapshot on write failure', async () => {
    const f = fixture(), original = f.rooms.view('team', scope)
    const roles = original.roles.map(role => ({ id: role.id, instruction: '更新职责', capabilities: role.capabilities }))
    await expect(f.rooms.workflow('team', { action: 'roles', roles: [roles[0], { ...roles[1], instruction: '' }] }, scope)).rejects.toThrow('职责')
    expect(f.rooms.view('team', scope).roles).toEqual(original.roles)
    const write = vi.spyOn(f.store, 'put').mockImplementation(() => { throw new Error('disk unavailable') })
    await expect(f.rooms.workflow('team', { action: 'roles', roles }, scope)).rejects.toThrow('disk unavailable')
    write.mockRestore()
    expect(f.rooms.view('team', scope).roles).toEqual(original.roles)
    await expect(f.rooms.workflow('team', { action: 'roles', roles }, { ...scope, userId: 'other' })).rejects.toThrow('不存在')
  })

  it.each([[null, { id: 'reviewer', capabilities: ['review'] }], [{ id: 'worker' }, { id: 'reviewer', capabilities: ['review'] }], [{ id: 'worker', capabilities: [] }, { id: 'worker', capabilities: [] }]])('rejects malformed member patches without changing the room: %j', async roles => {
    const f = fixture(), before = f.rooms.view('team', scope)
    await expect(f.rooms.workflow('team', { action: 'capabilities', roles }, scope)).rejects.toThrow()
    expect(f.rooms.view('team', scope)).toEqual(before)
  })

  it('keeps the capabilities-only API compatible and reroutes draft tasks after a custom capability moves', async () => {
    const f = fixture(), git = (...args: string[]) => execFileSync('git', args, { cwd: f.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    git('init', '-b', 'main'); git('config', 'user.name', 'Role Test'); git('config', 'user.email', 'roles@example.invalid')
    writeFileSync(join(f.dir, '.gitignore'), '/roles.json\n/roles.json.rooms/\n/sessions.json\n/acp-conversations.sqlite*\n')
    writeFileSync(join(f.dir, 'README.md'), 'test\n'); git('add', 'README.md', '.gitignore'); git('commit', '-m', 'initial')
    const original = f.rooms.view('team', scope)
    f.rooms.create({ ...original, id: 'routing', roles: [
      original.roles[0]!, { id: 'alternate', name: '备选', engineId: 'test', instruction: '按证据实施', capabilities: ['general'] }, original.roles[1]!,
    ] }, scope)
    const prepared = await f.rooms.workflow('routing', { action: 'prepare', id: 'plan', goal: '分析数据', tasks: [{ id: 'analysis', title: '数据分析', instruction: '检查数据', capabilities: ['数据分析'], dependsOn: [], acceptanceCriteria: ['提供可复现证据'] }] }, scope)
    expect(prepared.workflows![0]!.tasks[0]!.roleId).toBe('worker')
    const changed = await f.rooms.workflow('routing', { action: 'capabilities', roles: prepared.roles.map(role => ({ id: role.id, capabilities: role.id === 'alternate' ? ['数据分析'] : role.id === 'worker' ? ['backend'] : role.capabilities })) }, scope)
    expect(changed.workflows![0]!.tasks[0]).toMatchObject({ roleId: 'alternate', capabilities: ['数据分析'], state: 'pending' })
    expect(changed.roles.map(role => role.instruction)).toEqual(prepared.roles.map(role => role.instruction))
    expect(new RoleRoomStore(f.file).get('routing')!.workflows).toEqual(changed.workflows)
  })

  it('rejects role edits while the connected engine is executing', async () => {
    const f = fixture(), room = await f.rooms.connectRole('team', 'worker', scope)
    f.peers[0]!.onRequest('session/prompt', () => new Promise(() => {}))
    expect(f.host.prompt(room.roles[0]!.sessionId!, scope, 'working').ok).toBe(true)
    await expect(f.rooms.workflow('team', { action: 'roles', roles: room.roles }, scope)).rejects.toThrow('执行')
    expect(f.rooms.view('team', scope).roles).toEqual(room.roles)
  })
})
