import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import ts from 'typescript'
import { resolveWorkspaceNodeTool } from '../../desktop/node-tools.mjs'
import { verifyWorkbenchClient } from '../../desktop/verify-workbench-client.mjs'

const plugin = fileURLToPath(new URL('../../dsh-plugins/lumo-ui/', import.meta.url))

test('the desktop UI emits its type entrypoints and activates the copied browser bundle', () => {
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
    // Use the production document editors and their transitive browser imports;
    // source-only tests do not exercise module initialization in the VM gate.
    const evidence = verifyWorkbenchClient(root)
    assert.ok(evidence.slotCount > 0)
    assert.ok(evidence.themeCount > 0)
    assert.match(evidence.sha256, /^[a-f0-9]{64}$/u)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
