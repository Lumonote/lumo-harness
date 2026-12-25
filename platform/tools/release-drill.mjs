/** Exercise the real migration runner against the last stable schema, without a host DSN. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const root = fileURLToPath(new URL('../../', import.meta.url))
const deploy = join(root, 'platform/deploy')
const image = 'pgvector/pgvector:pg16'
const migrationDir = 'platform/deploy/migrations/'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()

export function migrationPlan(previousTag) {
  assert.match(previousTag, /^v\d+\.\d+\.\d+$/u)
  const previousCommit = git('rev-parse', '--verify', `refs/tags/${previousTag}^{commit}`)
  const commit = git('rev-parse', 'HEAD')
  const previous = git('ls-tree', '-r', '--name-only', previousCommit, '--', migrationDir)
    .split('\n').filter(name => name.endsWith('.sql')).map(name => name.slice(migrationDir.length)).sort()
  assert(previous.length, 'Previous release has no schema history')
  const files = readdirSync(join(root, migrationDir), { withFileTypes: true }).filter(entry => entry.name.endsWith('.sql'))
  const migrations = files.map(entry => {
    assert(entry.isFile() && /^\d+_[a-z0-9_]+\.sql$/u.test(entry.name), 'Invalid migration entry')
    return { version: entry.name.slice(0, -4), sha256: sha256(readFileSync(join(root, migrationDir, entry.name))) }
  }).sort((a, b) => a.version < b.version ? -1 : 1)
  const names = migrations.map(({ version }) => version + '.sql')
  assert.deepEqual(names.slice(0, previous.length), previous, 'Migrations must append to published schema history')
  // The rehearsal copies only these byte-identical files; no scripts from an old release are run.
  git('diff', '--exit-code', '--quiet', previousCommit, '--', ...previous.map(name => migrationDir + name))
  git('diff', '--exit-code', '--quiet', commit, '--', migrationDir, 'platform/deploy/migrate.sh')
  assert.deepEqual(git('ls-tree', '-r', '--name-only', commit, '--', migrationDir)
    .split('\n').filter(path => path.endsWith('.sql')).sort(), names.map(name => migrationDir + name))
  return { commit, previousTag, previousCommit, previousCount: previous.length, migrations }
}

export async function rehearse(plan, reference = image) {
  assert([image, 'postgres:17-alpine'].includes(reference))
  const docker = (args, input) => execFileSync('docker', args, {
    timeout: 120_000, maxBuffer: 32 * 1024 * 1024, input, stdio: ['pipe', 'pipe', 'pipe'],
  })
  const imageId = docker(['image', 'inspect', '--format', '{{.Id}}', reference]).toString().trim()
  assert.match(imageId, /^sha256:[a-f0-9]{64}$/u)
  const stage = mkdtempSync(join(tmpdir(), 'lumo-release-drill-'))
  let id
  try {
    mkdirSync(join(stage, 'migrations'))
    copyFileSync(join(deploy, 'migrate.sh'), join(stage, 'migrate.sh'))
    // Run only a fresh, network-isolated container. No port, mount or credential is accepted.
    id = docker(['run', '--pull=never', '--detach', '--network=none',
      '--tmpfs', '/var/lib/postgresql/data:rw,nosuid,size=256m',
      '--env', 'POSTGRES_HOST_AUTH_METHOD=trust', imageId]).toString().trim()
    assert.match(id, /^[a-f0-9]{64}$/u)
    const run = (args, input) => docker(['exec', '-i', '--user', 'postgres', id, ...args], input)
    for (let i = 0; ; i++) {
      try {
        // The entrypoint starts a temporary Unix-socket server before exec'ing postgres.
        run(['sh', '-ec', 'test "$(cat /proc/1/comm)" = postgres && pg_isready -q -U postgres'])
        break
      } catch (error) {
        if (i >= 119) throw error
        await sleep(500)
      }
    }
    const sql = (db, query) => run(['psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-d', db, '-c', query]).toString().trim()
    const migrate = count => {
      for (const { version } of plan.migrations.slice(0, count)) {
        const file = 'migrations/' + version + '.sql'
        copyFileSync(join(deploy, file), join(stage, file))
      }
      docker(['cp', stage + '/.', id + ':/tmp/'])
      run(['env', 'DATABASE_URL=postgres', 'LC_ALL=C', 'bash', '/tmp/migrate.sh'])
    }
    const inspect = (db, count) => {
      const versions = sql(db, 'SELECT version FROM lumo_schema_migrations ORDER BY version COLLATE "C"').split('\n')
      assert.deepEqual(versions, plan.migrations.slice(0, count).map(entry => entry.version))
      const rows = sql(db, "SELECT row_to_json(h) FROM lumo_service_heartbeats h WHERE service='release-drill'")
      assert.equal(JSON.parse(rows).status, 'ready')
      const schema = run(['pg_dump', '--schema-only', '--no-owner', '--no-privileges', db]).toString()
        .replace(/^\\(?:un)?restrict .+$/gmu, '')
      return { rows: sha256(rows), schema: sha256(schema) }
    }
    run(['psql', '-X', '-v', 'ON_ERROR_STOP=1', '-d', 'postgres'],
      readFileSync(new URL('./release-drill-bootstrap.sql', import.meta.url)))
    migrate(plan.previousCount)
    sql('postgres', "INSERT INTO lumo_service_heartbeats (service,instance,status,version) VALUES ('release-drill','node-1','ready','previous')")
    const before = inspect('postgres', plan.previousCount)
    const backup = run(['pg_dump', '-Fc', '--no-owner', '--no-privileges', 'postgres'])
    assert(backup.length > 0)
    migrate(plan.migrations.length)
    const upgraded = inspect('postgres', plan.migrations.length)
    assert.equal(upgraded.rows, before.rows)
    migrate(plan.migrations.length)
    assert.deepEqual(inspect('postgres', plan.migrations.length), upgraded, 'Migration replay changed upgraded database')
    run(['createdb', '--template=template0', 'rollback'])
    run(['pg_restore', '--exit-on-error', '--no-owner', '--no-privileges', '-d', 'rollback'], backup)
    const restored = inspect('rollback', plan.previousCount)
    assert.deepEqual(restored, before, 'Restored schema or heartbeat differs from backup source')
    return { ...plan, image: reference, imageId, backup: { bytes: backup.length, sha256: sha256(backup) }, before, upgraded, restored }
  } finally {
    rmSync(stage, { recursive: true, force: true })
    if (/^[a-f0-9]{64}$/u.test(id)) docker(['rm', '-fv', id])
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  assert(process.argv.length === 3 || process.argv.length === 4, 'Usage: node release-drill.mjs vX.Y.Z [postgres:17-alpine]')
  console.log(JSON.stringify(await rehearse(migrationPlan(process.argv[2]), process.argv[3]), null, 2))
}
