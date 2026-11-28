import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir, devNull } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { assertStartChildRequest, parseProjectWorkspaceBindings, projectReference, type ProjectWorkspaceBinding, type StartChildRequest } from '../../../shared/seam-contracts/subagent-host.ts'
import { resolveProjectWorkspace } from '../src/project-workspace.ts'
import { describeProjectWorkspace } from '../../subagent-remote/src/project-workspace.ts'
import { runChild } from '../src/run.ts'

const roots: string[] = [], contexts: Context[] = []
afterEach(async () => { for (const ctx of contexts.splice(0)) await ctx.fiber.dispose(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
const git = (root: string, ...args: string[]) => execFileSync('git', ['-c', `core.hooksPath=${devNull}`, ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'lumo-node-workspace-')); roots.push(directory)
  const local = join(directory, 'local'), server = join(directory, 'server')
  await mkdir(local); await writeFile(join(local, 'README.md'), 'base\n')
  git(local, 'init', '--initial-branch=main'); git(local, 'add', '.')
  git(local, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base')
  git(directory, 'clone', '--no-hardlinks', local, server)
  const binding: ProjectWorkspaceBinding = { realm: 'realm', projectId: 'project', repository: 'org/project', revision: git(local, 'rev-parse', 'HEAD'), workspaceRoot: local }
  return { directory, local, server, binding, remote: { ...binding, workspaceRoot: server } }
}

it('runs a project on a different authorized node directory without sending its local absolute path', async () => {
  const f = await fixture()
  const project = await describeProjectWorkspace('realm', f.local, parseProjectWorkspaceBindings([f.binding]))
  expect(project).toEqual(projectReference(f.binding))
  expect(JSON.stringify(project)).not.toContain(f.local)
  const ctx = new Context(); contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx); await ctx.plugin(AgentLoop, { agents: [] })
  const cwd: (string | undefined)[] = []
  ctx.on('agent/created', async ({ agent }) => { cwd.push(agent.session.header.cwd) })
  ctx.llm.registerAdapter(['mock'], new (class extends LlmAdapter { override async *stream(): AsyncIterable<StreamChunk> { yield { type: 'text-delta', index: 0, text: 'remote project result' }; yield { type: 'finish', reason: { kind: 'stop' } } } })())
  const request: StartChildRequest = { realm: 'realm', childId: 'child-project', project, parent: { sessionId: 'parent', delegationDepth: 0, provider: 'mock', model: 'mock' },
    descriptor: { version: 2, mode: 'one-shot', provider: 'remote' }, prompt: [{ type: 'text', text: 'work on this bound project' }], callbackUrl: 'http://parent.invalid/subagent/result/child-project/0123456789abcdef' }
  assertStartChildRequest(request)
  const delivery = vi.fn(async () => {})
  await runChild(ctx, request, new Map(), delivery, undefined, { resolveWorkspace: () => resolveProjectWorkspace(request.realm, request.project, [f.remote]) })
  expect(cwd).toEqual([await resolveProjectWorkspace('realm', project, [f.remote])])
  expect(cwd[0]).not.toBe(f.local)
  expect(delivery.mock.calls[0]).toEqual([request, expect.objectContaining({ ok: true, stopReason: 'completed' })])
})

it('rejects a wrong project, realm, repository, revision and moved server HEAD', async () => {
  const f = await fixture(), ref = projectReference(f.binding)
  for (const patch of [{ projectId: 'other' }, { repository: 'other/repo' }, { revision: 'f'.repeat(40) }]) {
    await expect(resolveProjectWorkspace('realm', { ...ref, ...patch }, [f.remote])).rejects.toThrow('not authorized')
  }
  await expect(resolveProjectWorkspace('other', ref, [f.remote])).rejects.toThrow('not authorized')
  await writeFile(join(f.server, 'README.md'), 'new version\n'); git(f.server, 'add', '.')
  git(f.server, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'moved')
  await expect(resolveProjectWorkspace('realm', ref, [f.remote])).rejects.toThrow('HEAD differs')
})

it('rejects path injection, unbound workspaces and symlinks escaping the installed local root', async () => {
  const f = await fixture(), outside = join(f.directory, 'unbound')
  await mkdir(outside); await symlink(outside, join(f.local, 'escape'))
  await expect(describeProjectWorkspace('realm', outside, [f.binding])).rejects.toMatchObject({ code: 'REMOTE_PROJECT_BINDING_REQUIRED' })
  await expect(describeProjectWorkspace('realm', join(f.local, 'escape'), [f.binding])).rejects.toMatchObject({ code: 'REMOTE_PROJECT_BINDING_REQUIRED' })
  expect(() => parseProjectWorkspaceBindings([{ ...f.binding, workspaceRoot: '../relative' }])).toThrow()
  expect(() => parseProjectWorkspaceBindings([f.binding, f.binding])).toThrow('ambiguous')
  await expect(resolveProjectWorkspace('realm', { ...projectReference(f.binding), workspaceRoot: f.local } as never, [f.remote])).rejects.toThrow('paths are not accepted')
  expect(() => assertStartChildRequest({ realm: 'realm', childId: 'child', callbackUrl: 'http://parent.invalid/x', prompt: [], descriptor: {}, parent: { sessionId: 'parent', delegationDepth: 0, cwd: f.local } })).toThrow('parent.cwd')
  expect(await describeProjectWorkspace('realm', undefined, [])).toBeUndefined()
})
