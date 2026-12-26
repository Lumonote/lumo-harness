import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { constants, runInNewContext } from 'node:vm'
import { test } from 'node:test'
import ts from 'typescript'
import { resolveWorkspaceNodeTool } from '../../desktop/node-tools.mjs'
import { verifyWorkbenchClient } from '../../desktop/verify-workbench-client.mjs'

const plugin = fileURLToPath(new URL('../../dsh-plugins/lumo-ui/', import.meta.url))

// Exercise the exact production lazy entry points from the staged package.
// The VM's default loader maps only the app-local URL prefix to file URLs.
async function exerciseLazyViews(root) {
  const require = createRequire(join(root, 'package.json'))
  const react = require('react'), loaders = []
  const hostReact = { ...react, lazy(load) { loaders.push(load); return react.lazy(load) } }
  const code = readFileSync(join(root, 'lib/client.js'), 'utf8')
    .replaceAll('/lumo/api/ui-assets/', pathToFileURL(join(root, 'lib/ui-assets')).href + '/')
  const location = { origin: 'https://fixture.invalid', search: '' }
  let record
  const window = { location, __ModuleLoader__: { load(value) { record = value } } }
  const document = { createElement() { return { dataset: {} } }, head: { appendChild() {} } }
  runInNewContext(code, { document, window, TextEncoder, TextDecoder, atob, btoa, location, URLSearchParams, URL },
    { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER })
  record.factory(name => {
    if (name === 'react') return hostReact
    if (name === 'react/jsx-runtime' || name === 'react-dom') return require(name)
    if (name.startsWith('@deepseek-ai/')) return {}
    throw Error('Unexpected lazy dependency ' + name)
  })
  const startup = loaders.length
  assert.ok(startup > 0)
  // Loading Knowledge adds the two nested editor loaders. Iterate those too.
  for (const load of loaders) {
    const { default: View } = await load()
    assert.equal(typeof View({ input: {} }).type, 'function')
  }
  assert.ok(loaders.length >= startup + 2)
}

test('the desktop UI emits its type entrypoints and activates the copied browser bundle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lumo-ui-build-'))
  try {
    const config = ts.getParsedCommandLineOfConfigFile(join(plugin, 'tsconfig.json'), {
      outDir: join(root, 'lib/types'),
      tsBuildInfoFile: join(root, 'tsconfig.tsbuildinfo'),
    }, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => assert.fail(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')) })
    assert.ok(config)
    const program = ts.createProgram({ rootNames: config.fileNames, options: config.options, projectReferences: config.projectReferences })
    const diagnostics = [...config.errors, ...ts.getPreEmitDiagnostics(program)]
    assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: file => file,
      getCurrentDirectory: ts.sys.getCurrentDirectory,
      getNewLine: () => '\n',
    }))
    assert.equal(program.emit().emitSkipped, false)

    const manifest = JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8'))
    for (const entry of [manifest.types, manifest.exports['.'].types, manifest.exports['./client'].types]) {
      assert.ok(existsSync(join(root, entry)), `Missing advertised declaration: ${entry}`)
    }
    // The emitted declarations must carry the sibling modules they refer to.
    for (const source of ['dsh-plugins/acp-engines/src/embed.ts', 'dsh-plugins/dual-plugins/src/index.ts', 'shared/seam-contracts/asks.ts']) {
      assert.ok(existsSync(join(root, 'lib/types', source.replace(/\.ts$/u, '.d.ts'))), `Missing transitive declaration: ${source}`)
    }

    const upstream = fileURLToPath(new URL('../../../deepseek-harness/', import.meta.url))
    const bundle = spawnSync(process.execPath, [resolveWorkspaceNodeTool(plugin, upstream, 'tsdown'),
      '--config', 'tsdown.config.ts', '--filter', '@lumo/dsh-platform-ui/client', '--out-dir', join(root, 'lib'),
    ], { cwd: plugin, encoding: 'utf8' })
    assert.equal(bundle.status, 0, bundle.error?.message ?? bundle.stdout + bundle.stderr)
    writeFileSync(join(root, 'package.json'), JSON.stringify(manifest))
    symlinkSync(join(plugin, 'node_modules'), join(root, 'node_modules'), 'junction')
    cpSync(join(plugin, '../dual-plugins/src/mcp-relay.mjs'), join(root, 'lib/mcp-relay.mjs'))
    // Validate load boundaries and the actual DSH factory handoff.
    const evidence = verifyWorkbenchClient(root)
    assert.ok(evidence.assets.bytes < 4_000_000)
    assert.ok(evidence.assets.gzipBytes < 1_000_000)
    for (const page of ['library-word-editor', 'library-sheet-editor', 'knowledge-surface', 'market-surface', 'role-room-surface', 'inline-terminal-screen']) {
      assert.ok(evidence.assets.modules[page] > 0, 'Missing lazy module ' + page)
    }
    const assets = join(root, 'lib/ui-assets')
    const { files } = JSON.parse(readFileSync(join(assets, 'manifest.json'), 'utf8'))
    await exerciseLazyViews(root)
    const word = join(assets, files.find(file => file.startsWith('library-word-editor-')))
    assert.ok(readFileSync(word, 'utf8').includes('/lumo/api/document-assets/'))
    writeFileSync(word, 'export default {}')
    assert.throws(() => verifyWorkbenchClient(root), /UI asset digest mismatch/u)
    assert.ok(evidence.slotCount > 0)
    assert.ok(evidence.themeCount > 0)
    assert.match(evidence.sha256, /^[a-f0-9]{64}$/u)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
