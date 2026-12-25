import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { RoleRoomStore } from '../src/role-room-store.ts'
import type { RoleRoom } from '../src/role-room-model.ts'

const roots: string[] = []
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })))
const scope = { realm: 'local', userId: 'alice', projectId: 'project' }
const room = (id: string): RoleRoom => ({ ...scope, id, name: '代码复核', cwd: '/tmp', coordinatorId: 'reviewer',
  roles: [{ id: 'reviewer', name: '审核者', engineId: 'codex', instruction: '复核', skills: ['code-review'] }, { id: 'writer', name: '作者', engineId: 'codex', instruction: '实现' }], turns: [], createdAt: '2026-12-03T00:00:00.000Z' })

it('protects persisted roles and agent profiles across restart and releases removed references', () => {
  const root = mkdtempSync(join(tmpdir(), 'lumo-skill-dependencies-')); roots.push(root)
  const file = join(root, 'rooms.json'), store = new RoleRoomStore(file)
  store.put(room('review'))
  store.saveAgent({ id: 'expert', name: '专家', engineId: 'codex', instruction: '审核', skills: ['code-review'] }, scope)
  const restored = new RoleRoomStore(file)
  expect(restored.skillDependencies('package-id', ['code-review'], scope).map(item => item.kind).sort()).toEqual(['agent', 'role'])
  expect(restored.skillDependencies('unrelated', ['other'], scope)).toEqual([])
  restored.remove('review'); restored.removeAgent('expert', scope)
  expect(restored.skillDependencies('package-id', ['code-review'], scope)).toEqual([])
})

it('blocks archived references in other scopes without disclosing their names or identifiers', () => {
  const store = new RoleRoomStore()
  store.put({ ...room('private-room'), realm: 'other', userId: 'bob', projectId: 'secret-project', name: '秘密客户', archived: true })
  const dependencies = store.skillDependencies('package-id', ['code-review'], scope)
  expect(dependencies).toHaveLength(1)
  expect(dependencies[0]).toMatchObject({ kind: 'role', label: '其他身份或项目的角色引用' })
  expect(JSON.stringify(dependencies)).not.toMatch(/private-room|secret-project|秘密客户|bob/u)
  expect(store.skillDependencies('package-id', ['code-review'], scope)).toEqual(dependencies)
})
