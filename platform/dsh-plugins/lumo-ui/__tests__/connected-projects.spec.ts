import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ConnectedProjects } from '../src/connected-projects.ts'
import type { ConnectedServers } from '../src/connected-servers.ts'
import type { ProjectWorktrees } from '../../acp-engines/src/project-worktrees.ts'

const directories: string[] = []
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })
const identity = { realm: 'local', userId: 'alice', roles: ['user'] }, connectionId = 'a'.repeat(64)
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lumo-bindings-'))); directories.push(root)
  const cwd = join(root, 'repo'); mkdirSync(cwd); writeFileSync(join(cwd, 'README.md'), 'project reference')
  const snapshot = { root: cwd, commonDir: join(cwd, '.git'), branch: 'main', baseCommit: '1'.repeat(40) }
  const servers = { verify: vi.fn(async () => ({ account: { realm: 'team', userId: 'remote-alice' } })), forward: vi.fn(async () => ({ status: 200, body: Buffer.from(JSON.stringify({ id: 'project', name: 'Project', status: 'active' })) })) }
  const worktrees = { inspect: vi.fn(async () => snapshot) }, file = join(root, 'bindings.json')
  const make = () => new ConnectedProjects(file, servers as unknown as ConnectedServers, worktrees as unknown as ProjectWorktrees)
  const projects = make(), input = { projectId: 'project', repository: 'team/repo', engineId: 'codex', cwd, enabled: true, skills: ['review'], files: ['README.md'] }
  return { projects, input, servers, worktrees, file, make }
}
it('persists only explicitly selected local project context and survives restart', async () => {
  const f = fixture(), binding = await f.projects.bind(identity, connectionId, f.input)
  expect(binding).toMatchObject({ skills: ['review'], files: ['README.md'], realm: 'team', userId: 'remote-alice', enabled: true })
  expect(await f.make().resolve(identity, connectionId, 'project')).toEqual(binding)
  expect(f.projects.list({ ...identity, userId: 'bob' })).toEqual([])
  await expect(f.projects.resolve({ ...identity, userId: 'bob' }, connectionId, 'project')).rejects.toMatchObject({ status: 403 })
})
it.each([{ skills: ['../secret'] }, { files: ['../secret'] }, { files: ['/etc/passwd'] }, { files: ['missing.txt'] }, { skills: ['review', 'review'] }])('rejects invalid or unavailable project context %j before granting execution', async invalid => {
  const f = fixture()
  await expect(f.projects.bind(identity, connectionId, { ...f.input, ...invalid })).rejects.toMatchObject({ status: 422 })
  expect(f.projects.list(identity)).toEqual([])
})
it('clears removed context and refuses changed repository snapshots or revoked local bindings', async () => {
  const f = fixture(); await f.projects.bind(identity, connectionId, f.input)
  const binding = await f.projects.bind(identity, connectionId, { ...f.input, skills: [], files: [] })
  expect(binding.skills).toBeUndefined(); expect(binding.files).toBeUndefined()
  expect(JSON.parse(readFileSync(f.file, 'utf8'))[0]).not.toHaveProperty('skills')
  f.worktrees.inspect.mockImplementation(async () => ({ ...binding.snapshot, baseCommit: '2'.repeat(40) }))
  await expect(f.projects.resolve(identity, connectionId, 'project')).rejects.toMatchObject({ status: 409 })
  f.projects.remove(identity, binding.id)
  await expect(f.projects.resolve(identity, connectionId, 'project')).rejects.toMatchObject({ status: 403 })
})
