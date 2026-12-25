import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RoleRooms } from '../src/role-rooms.ts'
import { RoleRoomStore } from '../src/role-room-store.ts'
import { roomRole } from '../src/role-room-model.ts'
import { expertDefinition, ROLE_TEMPLATES } from '../src/role-templates.ts'
import { modelEngine, modelScope as scope } from './fixtures/model-engine.ts'

const cleanups: Array<() => void> = []
afterEach(() => { cleanups.splice(0).reverse().forEach(fn => fn()); vi.restoreAllMocks() })
function fixture() {
  const f = modelEngine(), file = join(f.dir, 'roles.json'), store = new RoleRoomStore(file)
  const skills = { list: vi.fn(async () => ({ skills: [], complete: true })), load: vi.fn(async (names: string[]) => `SKILL:${names.join(',')}`) }
  const rooms = new RoleRooms(f.host, store, undefined, skills)
  cleanups.push(f.cleanup, () => rooms.dispose())
  const worker = { id: 'worker', name: '专家', engineId: 'test', instruction: '核对实际证据', capabilities: ['testing'], skills: ['frontend-design'] }
  rooms.create({ id: 'team', name: '团队', cwd: f.dir, coordinatorId: 'reviewer', roles: [worker, { ...worker, id: 'reviewer', name: '评审', skills: ['review'] }] }, scope)
  return { ...f, rooms, store, file, skills, worker }
}
describe('reusable expert roles and room configuration', () => {
  it('persists personal and shared roles across projects, protects ownership and isolates realms', () => {
    const f = fixture(), otherProject = { ...scope, projectId: 'other-project' }, otherUser = { ...scope, userId: 'other-user' }
    const personal = f.rooms.saveAgent({ ...f.worker, visibility: 'personal' }, scope)
    const shared = f.rooms.saveAgent({ ...f.worker, id: 'shared', visibility: 'shared' }, scope)
    expect(f.rooms.listAgents(otherProject)).toEqual([personal, shared])
    expect(f.rooms.listAgents(otherUser)).toEqual([shared])
    expect(f.rooms.listAgents({ ...scope, realm: 'other-realm' })).toEqual([])
    expect(() => f.rooms.saveAgent({ ...shared, instruction: '覆盖' }, otherUser)).toThrow('冲突')
    expect(() => f.rooms.removeAgent(shared.id, otherUser)).toThrow('不存在')
    f.rooms.saveAgent({ ...personal, instruction: '更新个人定义', skills: ['testing'] }, otherProject)
    expect(new RoleRoomStore(f.file).listAgents(scope).find(role => role.id === personal.id)).toMatchObject({ instruction: '更新个人定义', skills: ['testing'], visibility: 'personal' })
    expect(f.rooms.view('team', scope).roles[0]).toMatchObject(f.worker)
  })
  it('rejects malformed visibility and Skill references before storing', () => {
    const f = fixture()
    expect(() => f.rooms.saveAgent({ ...f.worker, visibility: 'public' }, scope)).toThrow('范围')
    for (const skills of [['../private'], ['review', 'review'], ['a', 'b', 'c', 'd', 'e'], [null]]) expect(() => roomRole({ ...f.worker, skills })).toThrow('Skill')
    expect(f.rooms.listAgents(scope)).toEqual([])
  })
  it('loads only the selected member skills and deduplicates message Skill references', async () => {
    const f = fixture(), room = await f.rooms.connectRole('team', 'worker', scope), prompts: unknown[] = []
    f.peers[0]!.onRequest('session/prompt', params => { prompts.push(params); return { stopReason: 'end_turn' } })
    f.rooms.send('team', { id: 'one', mode: 'direct', targetRoleId: 'worker', text: '检查', skills: ['frontend-design'] }, scope)
    await vi.waitFor(() => expect(f.rooms.view('team', scope).busy).toBe(false))
    expect(f.skills.load).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(prompts)).toContain('SKILL:frontend-design')
    expect(JSON.stringify(prompts)).not.toContain('SKILL:review')
    expect(f.rooms.view('team', scope).roles[0]!.sessionId).toBe(room.roles[0]!.sessionId)
  })
  it('can remove saved role Skill references and restores them after restart', async () => {
    const f = fixture(), original = f.rooms.view('team', scope)
    await f.rooms.workflow('team', { action: 'roles', roles: original.roles.map(role => ({ ...role, skills: role.id === 'worker' ? [] : ['research'] })) }, scope)
    const restored = new RoleRoomStore(f.file).get('team')!
    expect(restored.roles[0]!.skills).toBeUndefined()
    expect(restored.roles[1]!.skills).toEqual(['research'])
  })
  it('changes a model before connecting and reconnects with the saved model after a switch', async () => {
    const f = fixture()
    f.rooms.configureRole('team', { roleId: 'worker', engineId: 'test', modelId: 'large' }, scope)
    const connected = await f.rooms.connectRole('team', 'worker', scope), previous = connected.roles[0]!.sessionId!
    const switched = f.rooms.configureRole('team', { roleId: 'worker', engineId: 'test', modelId: 'small' }, scope)
    expect(switched.roles[0]).toMatchObject({ modelId: 'small', skills: ['frontend-design'] })
    expect(switched.roles[0]!.sessionId).toBeUndefined()
    expect(f.host.get(previous, scope)?.state).toBe('detached')
    const reconnected = await f.rooms.connectRole('team', 'worker', scope)
    expect(reconnected.roles[0]!.sessionId).not.toBe(previous)
    expect(f.host.get(reconnected.roles[0]!.sessionId!, scope)?.modelId).toBe('small')
    expect(new RoleRoomStore(f.file).get('team')!.roles).toEqual(reconnected.roles)
  })
  it('switches tools, clears the previous model and rejects unavailable tools or other identities', () => {
    const f = fixture()
    vi.spyOn(f.host, 'probeStatic').mockReturnValue([...f.host.probeStatic(), { id: 'other', label: 'Other', available: true, protocol: 'acp' }])
    const changed = f.rooms.configureRole('team', { roleId: 'worker', engineId: 'other' }, scope)
    expect(changed.roles[0]).toMatchObject({ engineId: 'other' })
    expect(changed.roles[0]!.modelId).toBeUndefined()
    expect(() => f.rooms.configureRole('team', { roleId: 'worker', engineId: 'missing' }, scope)).toThrow('未就绪')
    expect(() => f.rooms.configureRole('team', { roleId: 'worker', engineId: 'test' }, { ...scope, userId: 'other' })).toThrow('不存在')
  })
  it('preserves the saved configuration on disk failure and forbids switching a running member', async () => {
    const f = fixture(), connected = await f.rooms.connectRole('team', 'worker', scope)
    const write = vi.spyOn(f.store, 'put').mockImplementation(() => { throw new Error('disk failed') })
    expect(() => f.rooms.configureRole('team', { roleId: 'worker', engineId: 'test', modelId: 'large' }, scope)).toThrow('disk failed')
    write.mockRestore()
    expect(f.rooms.view('team', scope).roles).toEqual(connected.roles)
    await f.rooms.connectRole('team', 'worker', scope)
    f.peers.at(-1)!.onRequest('session/prompt', () => new Promise(() => {}))
    f.host.prompt(connected.roles[0]!.sessionId!, scope, '执行中')
    expect(() => f.rooms.configureRole('team', { roleId: 'worker', engineId: 'test', modelId: 'large' }, scope)).toThrow('执行')
  })
  it('provides editable, complete expert definitions within the existing storage budget', () => {
    for (const template of ROLE_TEMPLATES) {
      const instruction = expertDefinition(template)
      expect(instruction).toContain(template.instruction)
      for (const section of ['定位与目标', '专业职责', '工作方法', '协作与边界', '交付与验收']) expect(instruction).toContain(section)
      expect(instruction.length).toBeLessThanOrEqual(2000)
      expect(roomRole({ ...template, instruction, engineId: 'test' }).instruction).toBe(instruction)
    }
  })
})
