import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { isTestPath, pruneRuntimeTests } from '../runtime-files.mjs'

const excluded = [
  'node_modules/zod/src/v3/tests/Mocker.ts', 'node_modules/zod/src/v3/benchmarks/primitives.ts',
  'node_modules/zod/src/v4/classic/tests/string.test.ts', 'node_modules/dep/dist/api.test.cjs.map',
  'dsh-node/src/nested/__tests__/fixture.json', 'dsh-node/src/thread.spec.tsx', 'client/history.e2e.mjs',
  'packages/test-support/loader-smoke/package.json', 'skills/scripts/test_parser.py',
  'python/site-packages/pkg/__pycache__/parser_test.cpython-313.pyc', 'skills/testdata/input.pdf',
  'desktop/src/memory_sync/storage_tests.rs', 'server/worker_test.go', 'policy/auth_test.rego',
  'tools/fixtures/browser.ts', 'vitest.web.perf.config.ts', 'native/tests/swift/WorkerTests.swift',
  'node_modules/agentic-flow/dist/router/test-onnx.js', 'node_modules/agentdb/dist/src/db-test.js',
  'node_modules/@claude-flow/cli/dist/src/transfer/test-seraphine.js', 'src/test-events.spec.ts',
  'deepseek-harness/snapshots/session/record/session.v4.jsonl', 'deepseek-harness/benchmarks/stream/run.bench.client.ts',
  'deepseek-harness/scripts/snapshots/python/result.json', 'deepseek-harness/scripts/session-snapshot-corpus.corpus.ts',
  'deepseek-harness/scripts/desktop-archive-workflow-test.ts', 'deepseek-harness/scripts/web-snapshot-slice.setup.ts',
  'node_modules/@deepseek-ai/dsh-web-frontend/stress-tests/reasoning-chunks.stress.ts',
  'platform/desktop/tauri.test.conf.json', 'platform/tools/ui-acceptance-fixture.mjs',
  'platform/tools/macos-cua-fixture.swift', 'platform/dsh-plugins/subagent-remote/smoke-node.ts',
  'src/testSetup/jest.js', 'types/index.test-d.ts', 'scripts/setups/vitest-setup-client.ts',
]
const retained = [
  'node_modules/@standard-schema/spec/dist/index.js', 'node_modules/@playwright/test/package.json',
  'node_modules/playwright/test.mjs', 'node_modules/playwright/lib/mcp/test/browserBackend.js',
  'node_modules/@iconify/utils/lib/emoji/test/parse.js', 'node_modules/@ai-sdk/provider-utils/dist/test/index.js',
  'node_modules/chrome-devtools-frontend/front_end/models/live-metrics/web-vitals-injected/spec/spec.js',
  'lib/node_modules/npm/lib/commands/test.js', 'node_modules/core-js/modules/es.regexp.test.js',
  'node_modules/yaml/dist/doc/directives.js', 'node_modules/zod/v4/core/index.js',
  'node_modules/yaml/dist/test-events.js', 'node_modules/react-dom/test-utils.js', 'node_modules/node-gyp-build/build-test.js',
  'dsh-node/src/spec.ts', 'src/latest.ts', 'python/lib/unittest/case.py', 'skills/templates/test-plan.md',
  'deepseek-harness/packages/session/src/snapshots/storage.ts', 'node_modules/cli/dist/benchmarks/index.js',
  'platform/dsh-plugins/agent-teams/src/acceptance.ts', 'platform/upstream/skills/snapshots/manifest.json',
]

test('classifies POSIX and Windows test paths without dropping runtime modules with similar names', () => {
  for (const path of [...excluded, ...retained]) {
    for (const name of [path, path.replaceAll('/', '\\')]) assert.equal(isTestPath(name), excluded.includes(path), name)
  }
})

test('prunes staged test trees and their workspace links without following links out of staging', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'lumo-stage-files-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = join(tmp, 'runtime')
  for (const path of [...excluded, ...retained, '../source/tests/keep.ts']) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), 'original')
  }
  symlinkSync('../source', join(root, 'source'), 'dir')
  symlinkSync('../packages/test-support/loader-smoke', join(root, 'node_modules/testkit'), 'dir')
  pruneRuntimeTests(root)
  assert.equal(pruneRuntimeTests(root), 0)
  assert.ok(!readdirSync(join(root, 'node_modules')).includes('testkit'))
  for (const path of excluded) assert.equal(existsSync(join(root, path)), false, path)
  for (const path of [...retained, 'source/tests/keep.ts']) assert.equal(readFileSync(join(root, path), 'utf8'), 'original', path)
})
