import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../../../..', import.meta.url))
const entry = join(root, 'platform/data-plane/dsh-node/src/index.ts')
const loader = join(root, 'platform/data-plane/dsh-node/node_modules/tsx/dist/loader.mjs')
const require = createRequire(join(root, 'deepseek-harness/vendor/include/package.json'))
interface Row { id?: string; disabled?: boolean; config?: Record<string, unknown>; insert?: Row[] }
const yaml = require('js-yaml') as { load(text: string): Row[] }

function bootstrap(mode: 'local' | 'standalone' | 'cluster', profile = 'web') {
  const directory = mkdtempSync(join(tmpdir(), 'platform-login-bootstrap-'))
  const rendered = join(directory, 'rendered.yml')
  const cli = join(directory, 'fixture.mjs')
  writeFileSync(cli, "import {copyFileSync} from 'node:fs';copyFileSync(process.argv[process.argv.indexOf('--patch')+1],process.env.LUMO_FIXTURE_PATCH);")
  try {
    const result = spawnSync(process.execPath, ['--import', loader, entry], {
      cwd: directory,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME,
        DSH_HOME: join(directory, 'dsh'), LUMO_RUNTIME_STATE_DIR: join(directory, 'runtime'),
        LUMO_SQLITE_PATH: join(directory, 'local.sqlite'),
        LUMO_DEPLOYMENT_MODE: mode, LUMO_DSH_PROFILE: profile, LUMO_ROLE: 'agent',
        LUMO_SEAM_MODE: mode === 'local' ? 'disabled' : 'host',
        LUMO_AUTO_INSTALL_PLUGINS: '0', LUMO_DSH_CLI: cli, LUMO_DSH_ROOT: join(root, 'deepseek-harness'),
        LUMO_PATCH_PATH: join(directory, 'patch.yml'), LUMO_FIXTURE_PATCH: rendered,
      },
      encoding: 'utf8', timeout: 15_000,
    })
    expect(result.status, String(result.error ?? '') + result.stderr + result.stdout).toBe(0)
    // Inspect the generated rows without executing headless !!js expressions.
    return yaml.load(readFileSync(rendered, 'utf8').replace(/!!js /gu, '!!str '))
  } finally { rmSync(directory, { recursive: true, force: true }) }
}

describe('platform-managed Web login composition', () => {
  it.each(['local', 'standalone', 'cluster'] as const)('uses Lumo branding in %s Web deployments', mode => {
    expect(bootstrap(mode).find(row => row.id === 'ui-brand-official')).toMatchObject({ disabled: true })
  })

  it.each(['standalone', 'cluster'] as const)('uses only platform account UI in %s Web deployments', mode => {
    const rows = bootstrap(mode)
    expect(rows.find(row => row.id === 'ui-settings-account')).toMatchObject({ disabled: true })
    expect(rows.find(row => row.id === 'ui-account-notifications')).toMatchObject({ disabled: true })
    expect(rows.find(row => row.id === 'ui-settings-models')).toEqual({
      id: 'ui-settings-models', config: { credentialOnboarding: false },
    })
    expect(rows.flatMap(row => row.insert ?? []).some(row => row.id === 'lumo-user-auth')).toBe(true)
    // Keep Host transport authentication intact; the proxy owns its cookie exchange.
    expect(rows.filter(row => /authentication/u.test(row.id ?? '') && row.disabled)).toEqual([])
  })

  it('does not add Web account overrides to local desktop or headless workers', () => {
    for (const rows of [bootstrap('local'), bootstrap('cluster', 'headless')]) {
      expect(rows.filter(row => ['ui-settings-account', 'ui-account-notifications', 'ui-settings-models'].includes(row.id ?? ''))).toEqual([])
    }
  })
})
