import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixtureResponse } from '../fixtures/ui-acceptance-data.mjs'
import { isInboxPage } from '../../dsh-plugins/lumo-ui/src/client/personal-inbox.ts'
import { assertFixtureHealth } from '../ui-acceptance.mjs'
import { ASK_SOURCES, loadAllAsks } from '../../dsh-plugins/lumo-ui/src/client/ask-sources.ts'
import { parseAttributedDiff } from '../../shared/seam-contracts/diff-attribution.ts'
import { diagnosticsReport } from '../../dsh-plugins/lumo-ui/src/runtime-diagnostics-report.ts'

const read = (path, mode) => fixtureResponse(new URL(path, 'http://fixture.invalid'), mode)

test('the runtime diagnostics fixture includes partial outages without exposing a local endpoint', () => {
  const path = '/lumo/api/ops/diagnostics'
  assert.equal(read(path, 'local').status, 501)
  for (const mode of ['standalone', 'cluster']) {
    const report = diagnosticsReport(read(path, mode).body)
    assert.equal(report.mode, mode)
    assert.equal(report.services.connector, 'failed')
    assert.equal(report.tasks.state, mode === 'cluster' ? 'ok' : 'disabled')
    assert.equal(report.targetVersion, report.dshVersion)
  }
})

test('diff review fixture preserves session identity and validated attribution', () => {
  for (const mode of ['local', 'standalone', 'cluster']) {
    const { body, status } = read('/lumo/api/diff-review?session=ui-fixture-diff', mode)
    assert.equal(status, 200)
    assert.equal(body.session_ref, 'ui-fixture-diff')
    assert.equal(body.entries.length, 1)
    const entry = parseAttributedDiff(body.entries[0])
    assert.equal(entry.session_id, body.session_ref)
    assert.equal(entry.agent_id, 'fixture-agent')
    assert.notEqual(entry.before, entry.after)
    assert.deepEqual(read('/lumo/api/diff-review?session=ui-fixture-empty', mode).body, { session_ref: 'ui-fixture-empty', entries: [] })
  }
})

test('all current management-panel reads have explicit fixture responses, including paired requests', () => {
  for (const path of [
    '/connector-executions/unresolved', '/run-tree', '/workforce/inbox', '/workforce/progress',
    '/team-quality/catalog', '/team-quality/collections', '/scheduler/clusters', '/ops/token-usage',
    '/model-operations/deployments', '/model-operations/metering/pending', '/identity-provider',
    '/recovery-requests', '/storage/quota', '/asks', '/dual/asks', '/connectors/capabilities',
  ]) assert.equal(read('/lumo/api' + path).status, 200, path)
  assert.equal(read('/lumo/api/not-a-fixture').status, 501, 'unknown reads must remain visible failures')
})

test('personal inbox and user-directory fixtures satisfy the current pagination contracts', () => {
  assert.equal(isInboxPage(read('/lumo/api/workforce/inbox?category=all&limit=50&cursor=').body), true)
  const page = read('/lumo/api/users?status=active&limit=20&offset=0').body
  assert.ok(Array.isArray(page.users))
  assert.ok(Number.isSafeInteger(page.total))
  assert.equal(typeof page.has_more, 'boolean')
  assert.ok(page.users.every(user => user.id && typeof user.display_name === 'string' && user.status === 'active'))
})

test('query-dependent reads preserve token date range and project quota scope', () => {
  const tokens = read('/lumo/api/ops/token-usage?from=2026-11-01&to=2026-11-30').body
  assert.equal(tokens.from, '2026-11-01')
  assert.equal(tokens.to, '2026-11-30')
  assert.deepEqual(tokens.totals, { tokens: 0, cost_usd: 0 })
  for (const project of ['', 'fixture-project']) {
    const result = read('/lumo/api/storage/quota?project_id=' + project).body
    assert.equal(result.quota.scope, project ? 'project' : 'realm')
    assert.equal(result.quota.project_id, project)
    assert.equal(result.accounting, 'retained-logical-reference-bytes')
    assert.equal(result.physical_gc_authorized, false)
    assert.ok(result.quota.revision > 0)
  }
})

test('read-only event fixtures initialize the actual stream protocols without fabricated mutations', () => {
  const tree = read('/lumo/api/run-tree/events')
  assert.equal(tree.status, 200)
  assert.equal(tree.eventStream, 'event: hello\ndata: {"seq":0}\n\n')
  assert.match(read('/lumo/api/asks/events').eventStream, /^: [^\n]+\n\n$/u)
  assert.deepEqual(read('/lumo/api/run-tree').body, { seq: 0, nodes: [] })
})

test('native device reads remain disabled and limited to the local deployment fixture', () => {
  assert.deepEqual(read('/lumo/api/device-actions', 'local').body, { actions: [], switches: { enabled: false, input: false, always_ask: true } })
  assert.deepEqual(read('/lumo/api/device-actions/calls', 'local').body, { calls: [] })
  const computer = read('/lumo/api/computer-use', 'local').body
  assert.equal(computer.enabled, false)
  assert.equal(computer.phase, 'disabled')
  assert.equal(computer.provider, null)
  assert.equal(computer.nativeSupport, false)
  assert.deepEqual(computer.events, [])
  assert.deepEqual(read('/lumo/api/remote-computer', 'local').body, { requests: [] })
  for (const mode of ['cluster', 'standalone']) {
    assert.equal(read('/lumo/api/device-actions', mode).status, 501)
    assert.equal(read('/lumo/api/device-actions/calls', mode).status, 501)
    assert.equal(read('/lumo/api/computer-use', mode).status, 404)
    assert.equal(read('/lumo/api/remote-computer', mode).status, 404)
  }
})

test('deployment fixtures retain real capability and cluster-only API boundaries', () => {
  for (const mode of ['local', 'standalone', 'cluster']) {
    const { deployment } = read('/lumo/api/overview', mode).body
    assert.equal(deployment.mode, mode)
    assert.equal(deployment.storage, mode === 'local' ? 'sqlite' : 'postgres')
    assert.equal(deployment.desktop, mode === 'local')
    assert.equal(deployment.distributed, mode === 'cluster')
    assert.equal(deployment.clusterReady, mode === 'cluster')
    assert.deepEqual(read('/lumo/api/capabilities', mode).body, { organization: mode === 'cluster', clusterReady: mode === 'cluster', sharedRuntimeInstall: true })
    for (const path of ['/identity-provider', '/workforce/inbox', '/workforce/progress', '/recovery-requests', '/storage/quota', '/collaboration/threads', '/connectors/capabilities']) {
      const response = read('/lumo/api' + path, mode)
      assert.equal(response.status, mode === 'cluster' ? 200 : 403, `${mode} ${path}`)
      if (mode !== 'cluster') assert.equal(response.body.error, 'CLUSTER_ONLY')
    }
    for (const path of ['/scheduler/clusters', '/model-operations/deployments', '/model-operations/metering/pending', '/registry/artifacts', '/registry/installations', '/registry/rollouts']) {
      assert.equal(read('/lumo/api' + path, mode).status, mode === 'local' ? 501 : 200, `${mode} ${path}`)
    }
  }
  const governance = read('/lumo/api/governance', 'local').body
  for (const key of ['features', 'departments', 'roles', 'permissions']) {
    assert.equal(governance[key].ok, false)
    assert.equal(governance[key].status, 501)
  }
  assert.deepEqual(governance.catalog.data, { skills: [] })
  const fleet = read('/lumo/api/collaboration/threads').body
  assert.deepEqual(fleet.capabilities, { threadRegistry: false, controlState: false })
  assert.deepEqual(fleet.errors, [])
  assert.deepEqual(fleet.pagination, { nextTaskCursor: '', nextThreadCursor: '', taskCount: 0 })
})

test('combined asks and lazy environment reads have explicit empty or disabled contracts in every mode', async () => {
  for (const mode of ['local', 'standalone', 'cluster']) {
    const asks = await loadAllAsks(async path => {
      const result = read(path, mode)
      assert.notEqual(result.status, 501, `${mode} ${path}`)
      if (result.status !== 200) throw Object.assign(new Error(result.body.error), { status: result.status })
      return result.body
    })
    assert.deepEqual(asks, { asks: [], errors: [] })
    assert.equal(ASK_SOURCES.length, 4)
    for (const path of ['/environment/device', '/environment/servers', '/remote-hosts', '/remote-hosts/asks']) {
      assert.equal(read('/lumo/api' + path, mode).status, mode === 'local' ? 200 : 404, `${mode} ${path}`)
    }
  }
  assert.deepEqual(read('/lumo/api/environment/device', 'local').body, { available: false, config: null, runners: [], status: { state: 'unconfigured', connected: false, paused: false } })
  assert.deepEqual(read('/lumo/api/environment/servers', 'local').body, { servers: [] })
  const remote = read('/lumo/api/remote-hosts', 'local').body
  assert.deepEqual(remote.hosts, [])
  assert.match(remote.target.dshSha, /^[a-f0-9]{40}$/u)
  assert.equal(typeof remote.target.version, 'string')
  assert.deepEqual(read('/lumo/api/connectors/capabilities').body, { manage: true, managedOAuth: false, draftRegistration: true })
})

test('fixture acceptance rejects swallowed missing reads and visible contract errors', () => {
  const report = { environment: 'isolated-source-fixture', fixtureReadFailures: [] }
  assert.doesNotThrow(() => assertFixtureHealth(report))
  const response = read('/lumo/api/new-panel-missing-contract')
  assert.throws(() => assertFixtureHealth({ ...report, fixtureReadFailures: [{ path: '/lumo/api/new-panel-missing-contract', status: response.status }] }), /missing an API response/u)
  assert.throws(() => assertFixtureHealth(report, ['用户目录响应无效，请重新读取。']), /unexpected alert/u)
  assert.doesNotThrow(() => assertFixtureHealth({ environment: 'deployment' }, ['A real deployment can report unavailable capabilities']))
})
