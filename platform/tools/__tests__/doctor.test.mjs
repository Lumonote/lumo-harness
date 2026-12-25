import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer as createHTTP } from 'node:http'
import { createServer as createTCP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cacheInventory, cleanCache } from '../doctor-cache.mjs'
import { diagnose, diskCheck, parseOptions } from '../doctor.mjs'
import { checkPort, localChecks } from '../doctor-services.mjs'

function scratch(t) {
  const directory = mkdtempSync(join(tmpdir(), 'lumo-doctor-'))
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  return directory
}

test('CLI keeps diagnosis, inventory and cleanup separate', () => {
  assert.equal(parseOptions(['--json', '--strict']).strict, true)
  assert.equal(parseOptions(['--clean', 'vite']).confirm, undefined)
  for (const args of [
    ['--confirm', 'abcd'], ['--clean', 'vite', '--clean', 'vite'], ['--clean', 'vite', '--cache'],
    ['--cache', '--strict'], ['--clean', 'vite', '--confirm='], ['--all'], ['--clean', 'vite', '--confirm', 'true'],
  ]) assert.throws(() => parseOptions(args))
})

test('disk warnings reflect available bytes', () => {
  assert.equal(diskCheck(5 * 1024 ** 3).status, 'warn')
  assert.equal(diskCheck(10 * 1024 ** 3).status, 'pass')
})

test('evidence is read-only and cleanup requires an unchanged preview', t => {
  const root = scratch(t)
  mkdirSync(join(root, '.build'))
  writeFileSync(join(root, '.build/report.json'), '{}')
  mkdirSync(join(root, 'node_modules/.vite/deps'), { recursive: true })
  const entry = join(root, 'node_modules/.vite/deps/cache')
  writeFileSync(entry, 'abc')
  const items = cacheInventory(root)
  assert.equal(items.find(item => item.id === 'build-evidence').deletable, false)
  assert.equal(items.find(item => item.id === 'vite').bytes, 3)
  const preview = cleanCache(root, 'vite')
  assert.equal(preview.action, 'preview')
  assert.equal(readFileSync(entry, 'utf8'), 'abc')
  writeFileSync(entry, 'changed')
  assert.throws(() => cleanCache(root, 'vite', preview.token), /指纹/)
  for (const id of ['.build', 'build-evidence', '../../outside', '/tmp', '__proto__']) {
    assert.throws(() => cleanCache(root, id, preview.token), /范围/)
  }
  writeFileSync(join(root, 'tsconfig.tsbuildinfo'), 'abc')
  assert.throws(() => cleanCache(root, 'tsbuildinfo', preview.token), /指纹/)
  assert.equal(cleanCache(root, 'vite', cleanCache(root, 'vite').token).action, 'cleaned')
  assert.equal(cleanCache(root, 'vite').action, 'absent')
  assert.equal(existsSync(entry), false)
  assert.equal(readFileSync(join(root, '.build/report.json'), 'utf8'), '{}')
  assert.equal(readFileSync(join(root, 'tsconfig.tsbuildinfo'), 'utf8'), 'abc')
})

test('cleanup rejects symlinks at parent, target and descendant, and rejects hard links', t => {
  const outside = scratch(t)
  mkdirSync(join(outside, '.vite'))
  writeFileSync(join(outside, '.vite/keep'), 'keep')
  for (const path of ['node_modules', 'node_modules/.vite', 'node_modules/.vite/nested']) {
    const root = scratch(t)
    mkdirSync(join(root, path, '..'), { recursive: true })
    symlinkSync(outside, join(root, path), 'junction')
    assert.equal(cacheInventory(root)[0].deletable, false)
    assert.throws(() => cleanCache(root, 'vite'), /链接/)
  }
  const root = scratch(t)
  linkSync(join(outside, '.vite/keep'), join(root, 'tsconfig.tsbuildinfo'))
  assert.throws(() => cleanCache(root, 'tsbuildinfo'), /链接/)
  assert.equal(readFileSync(join(outside, '.vite/keep'), 'utf8'), 'keep')
})

test('strict mode promotes optional warnings and a mismatched pin always fails', async t => {
  const directory = scratch(t)
  const root = join(directory, 'platform')
  const upstream = join(directory, 'deepseek-harness')
  const sha = 'a'.repeat(40)
  for (const path of [root, upstream]) {
    mkdirSync(join(path, 'node_modules'), { recursive: true })
    writeFileSync(join(path, 'package.json'), JSON.stringify({ engines: { node: '>=22' }, packageManager: 'pnpm@1.2.3' }))
    writeFileSync(join(path, 'node_modules/.modules.yaml'), 'packageManager: pnpm@1.2.3')
  }
  mkdirSync(join(root, 'dsh-plugins/lumo-ui'), { recursive: true })
  writeFileSync(join(root, 'dsh-plugins/lumo-ui/package.json'), '{}')
  writeFileSync(join(root, 'dsh-pin.json'), JSON.stringify({ sha }))
  mkdirSync(join(upstream, '.git'))
  writeFileSync(join(upstream, 'node_modules/semver.js'), 'exports.satisfies = (version, range) => range === ">=22"')
  const execute = async (path, command, arg) => {
    if (command === 'git') return arg === 'rev-parse' ? sha : ''
    return command === 'pnpm' ? '1.2.3' : null
  }
  const input = { root, execute, env: {}, services: async () => [] }
  assert.equal((await diagnose(input)).ok, true)
  assert.equal((await diagnose({ ...input, strict: true })).ok, false)
  writeFileSync(join(root, 'dsh-plugins/lumo-ui/package.json'), JSON.stringify({ dependencies: { absent: '^1.0.0' } }))
  assert.equal((await diagnose(input)).checks.find(c => c.id === 'platform.dependencies').status, 'fail')
  writeFileSync(join(root, 'dsh-pin.json'), JSON.stringify({ sha: 'b'.repeat(40) }))
  const report = await diagnose(input)
  assert.equal(report.ok, false)
  assert.equal(report.checks.find(c => c.id === 'upstream.pin').status, 'fail')
})

test('does not probe remote hosts or include credentials in reports', async () => {
  const checks = await localChecks({
    LUMO_TEST_PG_DSN: 'postgresql://user:secret@database.invalid:5432/db',
    SESSION_LOG_TEST_REDIS: 'rediss://user:secret@127.0.0.1',
    OBJECT_STORE_TEST_ENDPOINT: 'https://user:secret@remote.invalid',
  })
  assert.doesNotMatch(JSON.stringify(checks), /user|secret|\.invalid/)
  assert.ok(checks.slice(2).every(c => c.status === 'warn' && c.detail.includes('本机 IPv4')))
})

test('service probes check protocol replies and port occupancy, without sending DSN credentials', async t => {
  const listen = server => new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      t.after(() => server.close())
      resolve(server.address().port)
    })
  })
  const pg = await listen(createTCP(socket => socket.once('data', data => {
    assert.equal(data.toString('hex'), '0000000804d2162f')
    socket.end('N')
  })))
  const redis = await listen(createTCP(socket => socket.once('data', data => {
    assert.equal(data.toString(), '*1\r\n$4\r\nPING\r\n')
    socket.end('+PONG\r\n')
  })))
  const minio = await listen(createHTTP((req, res) => {
    assert.equal(req.url, '/minio/health/ready')
    assert.equal(req.headers.authorization, undefined)
    res.writeHead(200, { server: 'MinIO' }).end()
  }))
  assert.equal((await checkPort(pg)).status, 'warn')
  const checks = await localChecks({
    LUMO_TEST_PG_DSN: 'postgres://user:secret@127.0.0.1:' + pg + '/test',
    SESSION_LOG_TEST_REDIS: 'redis://user:secret@127.0.0.1:' + redis,
    OBJECT_STORE_TEST_ENDPOINT: '127.0.0.1:' + minio,
  })
  assert.deepEqual(checks.slice(2).map(c => c.status), ['pass', 'pass', 'pass'])
})
