import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const run = promisify(execFile), sha = 'a'.repeat(40)
const healthy = { schema: 1, service: 'lumo-server', version: '1.2.3', dshSha: sha, mode: 'standalone', ready: true, executionReady: true, dependencies: { webServer: true, agentLoop: true } }
test('actual entry health command validates HTTP identity, version and dependencies', { skip: process.env.LUMO_REMOTE_HEALTH_TEST !== '1' && 'requires loopback HTTP' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'lumo-health-command-'))
  mkdirSync(join(root, 'bin')); cpSync(new URL('../remote/lumo-node.sh', import.meta.url), join(root, 'bin/lumo-node'))
  writeFileSync(join(root, 'VERSION'), `version=1.2.3\ndsh_sha=${sha}\n`)
  let body = healthy, status = 200
  const paths = []
  const server = createServer((req, res) => { paths.push(req.url); res.writeHead(status); res.end(JSON.stringify(body)) })
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    const options = { env: { ...process.env, LUMO_NODE_BIN: process.execPath, LUMO_WEB_PORT: String(server.address().port) }, timeout: 6000 }
    await run('sh', [join(root, 'bin/lumo-node'), '--healthcheck'], options)
    for (const candidate of [
      { status: 404, body: healthy }, { status: 200, body: { ...healthy, service: 'other' } },
      { status: 200, body: { ...healthy, version: '2.0.0' } }, { status: 200, body: { ...healthy, dshSha: 'b'.repeat(40) } },
      { status: 200, body: { ...healthy, executionReady: false } }, { status: 200, body: { ...healthy, dependencies: { projects: false } } },
      { status: 200, body: { ...healthy, padding: 'x'.repeat(17_000) } },
    ]) {
      status = candidate.status; body = candidate.body
      await assert.rejects(run('sh', [join(root, 'bin/lumo-node'), '--healthcheck'], options))
    }
    assert.equal(paths.length, 8); assert.ok(paths.every(path => path === '/lumo/healthz'))
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }) }
})
