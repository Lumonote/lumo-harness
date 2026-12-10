import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { afterEach, describe, expect, it } from 'vitest'
import { installDiffAnnotator } from '../src/diff-annotator.ts'
import { DIFF_RECORD, type DiffAnnotator } from '../../../shared/seam-contracts/diff-attribution.ts'
const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
async function fixture() {
  const cwd = await mkdtemp(join(tmpdir(), 'lumo-diff-')), ctx = new Context()
  cleanup.push(() => rm(cwd, { recursive: true, force: true }), () => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionStore)
  const session = await createLiveSession(ctx, { id: SessionId('s1'), meta: { cwd } })
  const hooks: Record<string, (...args: any[]) => any> = {}
  let annotator!: DiffAnnotator
  installDiffAnnotator({ on: (name: string, handler: (...args: any[]) => any) => { hooks[name] = handler }, effect: () => {}, logger: { warn: () => {} },
    provide: (_name: string, value: DiffAnnotator) => { annotator = value }, get: (name: string) => ctx.get(name) } as unknown as Context)
  let model = { model: 'm', provider: 'p' }
  const execution = (file: string, name = 'str_replace_editor', args = {}) => ({ token: Symbol('call'), name, arguments: { command: 'str_replace', path: file, ...args }, callId: 'c1', agent: { id: 's1', session, model: { current: () => model } } })
  async function finish(exec: ReturnType<typeof execution>, error = false) {
    await hooks['tools/post-execute']!(exec, { isError: error }, async () => ({ kind: 'accept' }))
    hooks['tools/result']!(exec, { isError: error })
  }
  async function edit(file: string, content: string, error = false, name = 'str_replace_editor', args = {}) {
    const exec = execution(file, name, args)
    await hooks['tools/execute']!(exec, async () => {
      if (!error) { await mkdir(dirname(join(cwd, file)), { recursive: true }); await writeFile(join(cwd, file), content) }
      return { isError: error }
    })
    await finish(exec, error)
  }
  return { cwd, session, annotator, edit, execution, finish, execute: hooks['tools/execute']!, setModel: (value: typeof model) => { model = value } }
}
describe('diff attribution snapshots', () => {
  it('records actual post-image and original model/session as a replay-safe plugin record', async () => {
    const f = await fixture(); await writeFile(join(f.cwd, 'a.ts'), 'before\n')
    await f.edit('a.ts', 'actual after\n', false, 'str_replace_editor', { new_str: 'not the final output' })
    const rows = await f.annotator.query('s1')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ before: 'before\n', after: 'actual after\n', model_id: 'm', provider_id: 'p', session_id: 's1', source: 'file-snapshot' })
    expect(f.session.snapshotEvents().find(row => row.type === DIFF_RECORD)).toMatchObject({ ignorable: true })
  })
  it('records new files and skips failed edits, views and unsupported tools', async () => {
    const f = await fixture()
    await f.edit('new.ts', 'created', false, 'write')
    await f.edit('new.ts', 'failed', true)
    await f.edit('new.ts', 'created', false, 'str_replace_editor', { command: 'view' })
    await f.edit('new.ts', 'terminal output', false, 'shell')
    expect(await f.annotator.query('s1')).toHaveLength(1)
  })
  it('records native write file_path arguments when parent directories are created by the tool', async () => {
    const f = await fixture()
    await f.edit('new/nested/file.ts', 'created', false, 'write', { path: undefined, file_path: 'new/nested/file.ts' })
    expect(await f.annotator.query('s1')).toMatchObject([{ file: 'new/nested/file.ts', before: '', after: 'created', tool: 'write' }])
  })
  it('keeps the executing model attribution when model selection changes before result settlement', async () => {
    const f = await fixture(), exec = f.execution('a.ts', 'edit', { path: undefined, file_path: 'a.ts' })
    await writeFile(join(f.cwd, 'a.ts'), 'before')
    await f.execute(exec, async () => { await writeFile(join(f.cwd, 'a.ts'), 'after'); f.setModel({ model: 'later', provider: 'other' }); return { isError: false } })
    await f.finish(exec)
    expect(await f.annotator.query('s1')).toMatchObject([{ model_id: 'm', provider_id: 'p', before: 'before', after: 'after' }])
  })
  it('omits overlapping same-file mutations rather than assigning shared snapshots to either call', async () => {
    const f = await fixture(), first = f.execution('a.ts'), second = f.execution('./a.ts')
    await writeFile(join(f.cwd, 'a.ts'), 'before')
    await f.execute(first, async () => { await writeFile(join(f.cwd, 'a.ts'), 'first'); return { isError: false } })
    await f.execute(second, async () => { await writeFile(join(f.cwd, 'a.ts'), 'second'); return { isError: false } })
    await f.finish(first); await f.finish(second)
    expect(await f.annotator.query('s1')).toEqual([])
    await f.edit('a.ts', 'third')
    expect(await f.annotator.query('s1')).toMatchObject([{ before: 'second', after: 'third' }])
  })
  it('does not snapshot symlinks, binary files, or paths outside the workspace', async () => {
    const f = await fixture(), outside = await mkdtemp(join(tmpdir(), 'lumo-diff-outside-'))
    cleanup.push(() => rm(outside, { recursive: true, force: true }))
    await writeFile(join(outside, 'secret'), 'private')
    await symlink(join(outside, 'secret'), join(f.cwd, 'link'))
    await f.edit('link', 'changed')
    await symlink(outside, join(f.cwd, 'linked-parent'))
    await f.edit('linked-parent/new/path.ts', 'hidden from audit')
    await writeFile(join(f.cwd, 'binary'), 'a\0b'); await f.edit('binary', 'plain')
    expect(await f.annotator.query('s1')).toEqual([])
    expect(await readFile(join(outside, 'secret'), 'utf8')).toBe('changed')
  })
})
