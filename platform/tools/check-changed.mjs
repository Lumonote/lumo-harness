#!/usr/bin/env node
/** Local and CI entry point. Git pathspecs include staged, unstaged and new files. */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)

export function changedFiles(root, base = 'HEAD') {
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 << 20 }).split('\0').filter(Boolean)
  execFileSync('git', ['rev-parse', '--verify', `${base}^{commit}`], { cwd: root, stdio: 'pipe' })
  return [...new Set([...git(['diff', '--name-only', '-z', base, '--']), ...git(['ls-files', '--others', '--exclude-standard', '-z'])])]
}
export function affectedGoModules(platform, files, all = false) {
  const root = join(platform, 'control-plane')
  const modules = []
  const visit = (directory, prefix = '') => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || ['vendor', 'node_modules', '.git'].includes(entry.name)) continue
      const name = prefix + entry.name, path = join(directory, entry.name)
      if (existsSync(join(path, 'go.mod'))) modules.push(name)
      visit(path, `${name}/`)
    }
  }
  visit(root)
  const selected = new Set(modules.filter(name => all || files.some(path => path.startsWith(`platform/control-plane/${name}/`))))
  // A replaced sibling module is compiled into each dependent service.
  let expanded = true
  while (expanded) {
    expanded = false
    for (const name of modules) {
      if (selected.has(name)) continue
      const mod = readFileSync(join(root, name, 'go.mod'), 'utf8')
      if ([...selected].some(dep => [...mod.matchAll(/=>\s+(\.[^\s]+)/gu)].some(match => resolve(root, name, match[1]) === resolve(root, dep)))) { selected.add(name); expanded = true }
    }
  }
  return [...selected].sort()
}
function main() {
  const platform = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const root = resolve(platform, '..')
  const args = process.argv.slice(2).filter(arg => arg !== '--')
  const value = key => args.find(arg => arg.startsWith(`${key}=`))?.slice(key.length + 1)
  const base = value('--base') ?? process.env.LUMO_CHECK_BASE ?? 'HEAD'
  const scope = value('--scope') ?? 'all'
  if (!['all', 'ts', 'go'].includes(scope) || args.some(arg => !['--all', '--static', '--dry-run'].includes(arg) && !/^--(?:base|scope)=.+$/u.test(arg))) throw new Error('Usage: check-changed.mjs [--all] [--base=REF] [--scope=ts|go|all] [--static] [--dry-run]')
  const all = args.includes('--all'), onlyStatic = args.includes('--static'), dryRun = args.includes('--dry-run')
  const files = changedFiles(root, base)
  const run = (command, commandArgs, cwd = platform) => {
    console.log(`[check:changed] ${relative(root, cwd) || '.'}: ${command} ${commandArgs.join(' ')}`)
    if (dryRun) return
    const result = spawnSync(command, commandArgs, { cwd, env: process.env, stdio: 'inherit', shell: false })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`${command} failed (${result.status ?? result.signal})`)
  }
  const runNode = (entry, commandArgs) => run(process.execPath, [require.resolve(entry), ...commandArgs])
  const runPackageBin = (name, commandArgs) => {
    const manifestPath = require.resolve(`${name}/package.json`)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[name]
    if (typeof bin !== 'string') throw new Error(`No installed CLI found for ${name}`)
    run(process.execPath, [resolve(dirname(manifestPath), bin), ...commandArgs])
  }
  run('git', ['diff', '--check', base, '--'], root)
  const tsFiles = files.filter(path => /^platform\/(?:dsh-plugins|shared|data-plane|console)\//u.test(path) && /\.(?:[cm]?[jt]sx?|json)$/u.test(path))
  const gateChanged = files.some(path => path === 'platform/tools/check-changed.mjs' || path.startsWith('.githooks/') || path === '.github/workflows/ci.yml')
  const globalTS = all || gateChanged || files.some(path => /^platform\/(?:package\.json|pnpm-lock\.yaml|tsconfig.*|vitest.*)$/u.test(path) || path.startsWith('platform/dsh-overrides/'))
  if (!onlyStatic && scope !== 'go' && (globalTS || files.some(path => path.startsWith('platform/tools/')))) {
    const tests = readdirSync(join(platform, 'tools/__tests__')).filter(name => name.endsWith('.test.mjs')).map(name => `tools/__tests__/${name}`)
    run(process.execPath, ['--test', ...tests])
  }
  if (scope !== 'go' && (globalTS || tsFiles.length)) {
    // Reuse installed CLIs so a gate never bootstraps a package manager or fetches packages.
    run(process.execPath, ['tools/guards/run.mjs'])
    runNode('typescript/bin/tsc', ['-b', '--noEmit'])
    runNode('typescript/bin/tsc', ['-p', 'dsh-plugins/lumo-ui/tsconfig.check.json', '--noEmit'])
    for (const project of ['agent-teams', 'knowledge']) runNode('typescript/bin/tsc', ['-p', `dsh-plugins/${project}/eval/tsconfig.json`, '--noEmit'])
    if (!onlyStatic) {
      const full = globalTS || tsFiles.some(path => path.startsWith('platform/shared/') || !existsSync(join(root, path)) || !/\.[cm]?[jt]sx?$/u.test(path))
      runPackageBin('vitest', [...(full ? ['run'] : ['related', '--run', ...tsFiles.map(path => relative(platform, join(root, path))), '--passWithNoTests']), '--maxWorkers=2', '--testTimeout=30000', '--hookTimeout=30000'])
    }
  }
  if (scope !== 'ts') for (const module of affectedGoModules(platform, files, all || gateChanged || files.includes('platform/control-plane/check-changed.sh'))) {
    const cwd = join(platform, 'control-plane', module)
    run('bash', [join(platform, 'control-plane/check-changed.sh'), `--module=${module}`, ...(onlyStatic ? ['--static'] : [])], cwd)
  }
  if (!files.length && !all) console.log('[check:changed] No changes against ' + base)
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main() } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 }
}
