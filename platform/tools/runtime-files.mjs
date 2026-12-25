import { readdirSync, readlinkSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const testDirectories = new Set([
  'test', 'tests', '__tests__', '__test__', '__fixtures__', '__mocks__', '__snapshots__',
  'spec', 'specs', 'e2e', 'testdata', 'fixtures', 'test-support', 'stress-tests', 'testSetup',
])

// Public modules whose names overlap with test conventions. Check the path
// to the directory itself so a nested __tests__ still gets filtered.
const runtimeDirectories = [
  '/utils/lib/emoji/test',
  '/playwright/lib/mcp/test',
  '/provider-utils/dist/test',
  '/web-vitals-injected/spec',
]

// Compare complete path segments. In particular, @standard-schema/spec and
// @playwright/test are package identities, and spec.ts is a DSH runtime module.
export function isTestPath(relativePath) {
  const parts = relativePath.split(/[/\\]/u)
  for (let i = 0; i < parts.length; i++) {
    if (!testDirectories.has(parts[i])) continue
    if (parts[i - 1] === 'node_modules' || (parts[i - 2] === 'node_modules' && parts[i - 1].startsWith('@'))) continue
    const directory = '/' + parts.slice(0, i + 1).join('/')
    if (runtimeDirectories.some(suffix => directory.endsWith(suffix))) continue
    return true
  }
  const path = parts.join('/')
  const file = parts.at(-1)
  // DSH keeps replay sessions, expected workspaces and benchmarks outside
  // tests/. Only match those checkout roots, never a runtime's snapshots.
  if (/^deepseek-harness\/(?:snapshots|benchmarks|scripts\/snapshots)(?:\/|$)/u.test(path)) return true
  if (/^deepseek-harness\/(?:scripts|apps\/desktop\/scripts)\//u.test(path)
    && /(?:^|[.-])(?:bench|benchmark|fixtures?|smoke|snapshots?|test|vitest)[.-]/u.test(file)) return true
  if (path === 'platform/desktop/tauri.test.conf.json') return true
  if (/^platform\/tools\/(?:[\w-]+-(?:acceptance(?:-[\w-]+)?|fixture|smoke)|verify-[\w-]+-test-report)\.(?:mjs|swift)$/u.test(path)) return true
  if (/^platform\/dsh-plugins\/[^/]+\/(?:smoke(?:-[\w-]+)?\.ts|tools\/claude-local-smoke\.mjs)$/u.test(path)) return true
  // Zod's development benchmarks import ../tests/Mocker.js. Exclude both
  // together, keeping other packages' runtime benchmark commands intact.
  if (/(?:^|\/)zod\/(?:src\/v3|lib)\/benchmarks(?:\/|$)/u.test(path)) return true
  if (file === 'es.regexp.test.js' || /(?:^|\/)(?:playwright|npm\/lib\/commands)\/test\.[cm]?js$/u.test(path)) return false
  // These packages publish standalone test scripts beside their actual JS.
  // A global test-* glob would also remove react-dom/test-utils and YAML's
  // test-events module. Keep the rule scoped to known scripts and packages.
  if (/^test[-_].+\.[cm]?[jt]sx?$/u.test(file)) {
    const modules = parts.lastIndexOf('node_modules')
    if (parts.at(-2) === 'scripts' || path.endsWith('/transfer/test-seraphine.js')) return true
    if (modules >= 0 && ['agentic-flow', 'ruflo', 'pump', 'object-inspect', 'node-domexception'].includes(parts[modules + 1])) return true
  }
  return /\.(?:test|test-d|spec|e2e|bench)\.(?:d\.)?(?:[cm]?[jt]sx?|vue|svelte|py|sh|swift)(?:\.map|\.snap)?$/u.test(file)
    || /^(?:vitest|jest)-setup(?:-[\w-]+)?\.[cm]?[jt]s$/u.test(file)
    || /^(?:vitest|jest|playwright)\.(?:[\w-]+\.)*(?:config|setup|shared)\.[cm]?[jt]s$/u.test(file)
    || /^(?:conftest|test_.+|.+_test)(?:\.cpython-\d+)?\.pyc?$/u.test(file)
    || /(?:^|_)tests?\.(?:go|rs|rego)$/u.test(file)
    || /^test-.+\.sh$/u.test(file)
    || path.endsWith('/agentdb/dist/src/db-test.js')
    || /^tests?\.[cm]?[jt]sx?$/u.test(file)
}

// pnpm links to packages/test-support must not dangle once those workspaces
// are omitted. Compare the target lexically, even if it has already gone.
export function linksToTestPath(root, link) {
  const target = relative(root, resolve(dirname(link), readlinkSync(link)))
  return !isAbsolute(target) && target !== '..' && !target.startsWith('..' + sep) && isTestPath(target)
}

// Only call on a disposable build tree, after compilers have consumed native
// test targets. Never follow workspace links into the checkout or pnpm store.
export function pruneRuntimeTests(root) {
  let removed = 0
  function visit(directory, prefix) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === '.git') continue
      const rel = prefix + entry.name
      const path = join(directory, entry.name)
      if (isTestPath(rel) || (entry.isSymbolicLink() && linksToTestPath(root, path))) {
        rmSync(path, { recursive: entry.isDirectory() })
        removed++
      } else if (entry.isDirectory()) {
        visit(path, rel + '/')
      }
    }
  }
  visit(root, '')
  return removed
}
