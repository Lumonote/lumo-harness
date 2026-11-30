import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { assertWebRuntimeEntryPoints } from '../runtime-entrypoints.mjs'

const roots: string[] = []
afterEach(() => { roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })) })

it('rejects the installed-app failure even when the main web bundle exists', () => {
  const root = mkdtempSync(join(tmpdir(), 'lumo-web-entry-'))
  roots.push(root)
  const pkg = join(root, 'node_modules/@deepseek-ai/dsh-web-app')
  mkdirSync(join(pkg, 'lib'), { recursive: true })
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ type: 'module', exports: {
    '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
    './startup': { types: './lib/types/startup.d.ts', default: './lib/startup.js' },
  } }))
  writeFileSync(join(pkg, 'lib/index.js'), 'export const name = "web-runtime"')
  expect(() => assertWebRuntimeEntryPoints(root)).toThrow('@deepseek-ai/dsh-web-app/startup')
  writeFileSync(join(pkg, 'lib/startup.js'), '')
  expect(() => assertWebRuntimeEntryPoints(root)).toThrow('@deepseek-ai/dsh-web-app/startup')
  writeFileSync(join(pkg, 'lib/startup.js'), 'export const name = "web-startup"')
  expect(() => assertWebRuntimeEntryPoints(root)).not.toThrow()
  rmSync(join(pkg, 'lib/startup.js'))
  expect(() => assertWebRuntimeEntryPoints(root)).toThrow('@deepseek-ai/dsh-web-app/startup')
})
