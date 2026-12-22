import { execFileSync } from 'node:child_process'
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ProjectWorktrees, type WorkspaceTiming } from '../src/project-worktrees.ts'
import { darwinCloner } from '../src/worktree-clone-darwin.ts'

// Opt-in acceptance job. Missing CLT, no clone support, unexpected Git filters
// and a silent fallback must fail this job, never turn it into a green skip.
if (process.env.LUMO_REQUIRE_DARWIN_COW !== '1') throw new Error('Enable the native APFS acceptance suite explicitly')
const privateRoot = () => realpathSync(mkdtempSync(join(tmpdir(), 'lumo-cow-')))

it('macOS native clone refuses symlink traversal and existing destinations without overwriting them', async () => {
  expect(process.platform).toBe('darwin')
  const clone = await darwinCloner()
  const root = privateRoot()
  try {
    const source = join(root, 'source'), target = join(root, 'target')
    for (const dir of [source, target]) mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(source, 'file'), 'old')
    writeFileSync(join(target, 'file'), 'new')
    symlinkSync(join(source, 'file'), join(source, 'linked'))
    symlinkSync(source, join(source, 'link-dir'))
    symlinkSync(target, join(root, 'linked-target'))
    const copy = (name: string, dest = target) => clone(source, dest, [{ name, size: 3, executable: false }])
    for (const name of ['file', 'linked', 'link-dir/file', '../source/file', '/source/file', '.git/config']) {
      await expect(copy(name)).rejects.toThrow()
    }
    await expect(copy('file', join(root, 'linked-target'))).rejects.toThrow()
    expect(readFileSync(join(source, 'file'), 'utf8')).toBe('old')
    expect(readFileSync(join(target, 'file'), 'utf8')).toBe('new')
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 30_000)

// The system's APFS clone ID and private byte count are independent of the
// runner's method label. Read both before any isolation writes.
function apfsAttributes(paths: string[]): Array<{ cloneId: string; privateBytes: number }> {
  const script = String.raw`
import ctypes, json, os, struct, sys
fn = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True).fgetattrlist
fn.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_ulong]
fn.restype = ctypes.c_int
def attr(fd, flag):
    query = struct.pack('=HHIIIII', 5, 0, 0, 0, 0, 0, flag)
    data = ctypes.create_string_buffer(12)
    # FSOPT_ATTR_CMN_EXTENDED, ATTR_CMNEXT_CLONEID and ATTR_CMNEXT_PRIVATESIZE
    if fn(fd, query, data, 12, 0x20) != 0:
        raise OSError(ctypes.get_errno(), 'fgetattrlist')
    length, value = struct.unpack('=IQ', data.raw)
    if length != 12:
        raise ValueError('unsupported APFS attributes')
    return value
rows = []
for path in json.load(sys.stdin.buffer):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    rows.append({'cloneId': str(attr(fd, 0x100)), 'privateBytes': attr(fd, 0x8)})
    os.close(fd)
print(json.dumps(rows))
`
  return JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-S', '-B', '-c', script], {
    cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, encoding: 'utf8', timeout: 10_000, input: JSON.stringify(paths),
  }))
}

it('compares five alternating Git and fclonefileat worktree pairs and measures APFS sharing and isolation', async () => {
  expect(process.platform).toBe('darwin')
  await darwinCloner()
  const root = privateRoot()
  const before = process.env.LUMO_WORKTREE_COW
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
    cwd, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, encoding: 'utf8', stdio: 'pipe',
  }).trim()
  try {
    const payload = Buffer.alloc(8 * 1024 * 1024, 'z')
    const original = join(root, 'nested', 'asset')
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'core.autocrlf', 'input')
    mkdirSync(join(root, 'nested'))
    writeFileSync(original, payload)
    writeFileSync(join(root, '.gitignore'), 'private.build\n')
    writeFileSync(join(root, 'private.build'), 'ignored')
    git(root, 'add', '.')
    git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture')
    const manager = new ProjectWorktrees(), repo = await manager.inspect(root)
    const samples: Array<{ round: number; timing: WorkspaceTiming; privateBytes: number }> = []
    for (let round = 0; round < 5; round++) {
      const pair: string[] = []
      for (const enabled of round % 2 ? [true, false] : [false, true]) {
        process.env.LUMO_WORKTREE_COW = enabled ? '1' : '0'
        const expected = enabled ? 'clone' : 'checkout'
        const timings: WorkspaceTiming[] = []
        const tree = await manager.create(repo, 'measurement', expected + round, repo.baseCommit, t => timings.push(t))
        expect(timings).toHaveLength(1)
        expect(timings[0]!.method).toBe(expected)
        expect(git(tree.path, 'rev-parse', 'HEAD')).toBe(repo.baseCommit)
        expect(git(tree.path, 'status', '--porcelain')).toBe('')
        expect(() => statSync(join(tree.path, 'private.build'))).toThrow()
        const file = join(tree.path, 'nested', 'asset')
        expect(statSync(file).ino).not.toBe(statSync(original).ino)
        expect(readFileSync(file).equals(payload)).toBe(true)
        const attrs = apfsAttributes([original, file])
        expect(attrs[0]!.cloneId).not.toBe('0')
        expect(attrs[0]!.cloneId === attrs[1]!.cloneId).toBe(enabled)
        samples.push({ round: round + 1, timing: timings[0]!, privateBytes: attrs[1]!.privateBytes })
        pair[enabled ? 1 : 0] = file
      }
      const fd = openSync(pair[1]!, 'r+')
      try { expect(writeSync(fd, Buffer.alloc(4096, 'x'), 0, 4096, 0)).toBe(4096) } finally { closeSync(fd) }
      expect(readFileSync(pair[1]!)[0]).toBe('x'.charCodeAt(0))
      expect(readFileSync(pair[0]!).equals(payload)).toBe(true)
      expect(readFileSync(original).equals(payload)).toBe(true)
    }
    expect(git(root, 'status', '--porcelain')).toBe('')
    const summary = ['checkout', 'clone'].map(method => {
      const times = samples.filter(s => s.timing.method === method).map(s => s.timing.elapsedMs).sort((a, b) => a - b)
      return { method, count: times.length, p50Ms: times[2], p95Ms: times[4] }
    })
    console.info('worktree-darwin-benchmark', JSON.stringify({ node: process.version, arch: process.arch, git: git(root, '--version'), samples, summary }))
  } finally {
    if (before === undefined) delete process.env.LUMO_WORKTREE_COW
    else process.env.LUMO_WORKTREE_COW = before
    rmSync(root, { recursive: true, force: true })
  }
}, 180_000)
