import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { assertPristineProductSource, git } from '../dsh-overrides/assert-pristine.mjs'
import { applyLumoDshOverrides, overlayAssetPaths } from '../dsh-overrides/apply.mjs'
import { brandWebBuild } from '../dsh-overrides/brand-web.mjs'
import { projectPreviewFrontend, projectPreviewLibraries } from './artifact-projection.mjs'

const script = fileURLToPath(import.meta.url)
const overlayRoot = resolve(dirname(script), '../dsh-overrides')
const receiptName = '.lumo-upstream-build.json'

function inside(parent, child) {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)
}

function trackedFiles(source) {
  return git(source, ['ls-files', '-z'], null).toString().split('\0').filter(Boolean)
}

/** Only native build inputs belong here. Lumo plugins/artwork are applied later. */
export function upstreamBuildKey(source, environment, recipeFiles = [script, resolve(overlayRoot, 'apply.mjs'), ...overlayAssetPaths.map(path => resolve(overlayRoot, path))]) {
  const hash = createHash('sha256')
  hash.update(JSON.stringify({ commit: git(source, ['rev-parse', 'HEAD']).trim(), node: process.versions.node, platform: process.platform, arch: process.arch, environment }))
  for (const file of recipeFiles) hash.update(readFileSync(file))
  return hash.digest('hex')
}

/** Give pnpm its own module directories; only immutable installed packages are shared.
 * Workspace links point inside the stage, so the official compiler/bundler sees
 * the same graph as a native checkout, without writing through source directories.
 */
export function projectBuildDependencies(source, stage, manifests) {
  source = realpathSync(source)
  stage = realpathSync(stage)
  const workspaces = new Set(manifests.map(manifest => realpathSync(resolve(source, dirname(manifest)))))
  for (const manifest of manifests) {
    const from = resolve(source, dirname(manifest), 'node_modules')
    if (!existsSync(from)) continue
    const to = resolve(stage, dirname(manifest), 'node_modules')
    if (existsSync(to) && lstatSync(to).isSymbolicLink()) rmSync(to)
    mkdirSync(to, { recursive: true })
    const project = (input, output) => {
      for (const entry of readdirSync(input, { withFileTypes: true })) {
        // pnpm state, caches and virtual-store metadata must never be shared.
        if (entry.name.startsWith('.') && entry.name !== '.bin') continue
        const oldPath = resolve(input, entry.name), newPath = resolve(output, entry.name)
        if (entry.name === '.bin') {
          rmSync(newPath, { recursive: true, force: true })
          mkdirSync(newPath)
          for (const bin of readdirSync(oldPath)) {
            const filename = resolve(oldPath, bin)
            if (existsSync(filename)) copyFileSync(realpathSync(filename), resolve(newPath, bin))
          }
        } else if (entry.name.startsWith('@') && entry.isDirectory()) {
          mkdirSync(newPath, { recursive: true })
          project(oldPath, newPath)
        } else if (existsSync(oldPath)) {
          const target = realpathSync(oldPath)
          const destination = workspaces.has(target) ? resolve(stage, relative(source, target)) : target
          if (existsSync(newPath) && lstatSync(newPath).isSymbolicLink() && realpathSync(newPath) === destination) continue
          rmSync(newPath, { recursive: true, force: true })
          symlinkSync(destination, newPath, process.platform === 'win32' ? 'junction' : 'dir')
        }
      }
    }
    project(from, to)
  }
}

function stageSources(source, stage, files) {
  rmSync(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
  mkdirSync(stage, { recursive: true })
  for (const path of files) {
    // Snapshot fixtures can track generated links. Never import their mutable directories.
    if (path.split('/').includes('node_modules') || path.startsWith('.git/')) continue
    const input = resolve(source, path), output = resolve(stage, path)
    mkdirSync(dirname(output), { recursive: true })
    if (lstatSync(input).isSymbolicLink()) symlinkSync(readlinkSync(input), output)
    else copyFileSync(input, output)
  }
  applyLumoDshOverrides(stage)
}

function hashArtifacts(root, paths) {
  const hash = createHash('sha256')
  let count = 0
  const walk = path => {
    if (!existsSync(path)) return
    const stat = lstatSync(path)
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path).sort()) walk(resolve(path, entry))
    } else {
      hash.update(relative(root, path)).update('\0')
      hash.update(stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path)).update('\0')
      count++
    }
  }
  for (const path of paths) walk(resolve(root, path))
  return { digest: hash.digest('hex'), count }
}

/** A failed/incomplete build can never certify cached output. */
export function reuseOrBuild({ stage, key, paths, required, build, finalize = () => {} }) {
  const marker = resolve(stage, receiptName)
  let previous
  try { previous = JSON.parse(readFileSync(marker, 'utf8')) } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
  const complete = () => required.every(path => existsSync(resolve(stage, path)) && lstatSync(resolve(stage, path)).size > 0)
  const actual = previous?.key === key && complete() ? hashArtifacts(stage, paths) : undefined
  const reused = actual !== undefined && actual.count > 0 && actual.digest === previous.artifacts?.digest
  // Delete before calling any producer: an interrupted refresh must be retried.
  rmSync(marker, { force: true })
  if (reused) console.log('Lumo: 复用已校验的上游基础产物（跳过原生构建）')
  else {
    console.log('Lumo: 基础产物缺失或已变化，执行上游原生构建')
    build()
    if (!complete()) throw new Error('Upstream build succeeded but required artifacts are missing')
  }
  finalize()
  const artifacts = hashArtifacts(stage, paths)
  mkdirSync(stage, { recursive: true })
  const temporary = `${marker}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ key, artifacts }, null, 2)}\n`)
  renameSync(temporary, marker)
  return { reused, artifacts }
}

/** Shared by preview and release, under desktop-runtime.lock held by the caller. */
export function buildUpstreamArtifacts(source, stage) {
  source = realpathSync(source)
  stage = resolve(stage)
  const stageLocation = existsSync(stage) ? realpathSync(stage) : resolve(realpathSync(dirname(stage)), stage.split(sep).at(-1))
  if (inside(source, stageLocation) || inside(stageLocation, source)) throw new Error('Build stage must be outside the upstream checkout')
  assertPristineProductSource(source)
  const manifest = JSON.parse(readFileSync(resolve(source, 'package.json'), 'utf8'))
  const require = createRequire(resolve(source, 'package.json'))
  if (!require('semver').satisfies(process.versions.node, manifest.engines.node)) {
    throw new Error(`Native upstream build requires Node ${manifest.engines.node}; current Node is ${process.versions.node}. Select a compatible full Node distribution (including include/node headers).`)
  }
  const files = trackedFiles(source)
  const manifests = files.filter(path => path === 'package.json' || path.endsWith('/package.json'))
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith('DSH_CLIENT_')).sort(([a], [b]) => a.localeCompare(b)))
  environment.DSH_CLIENT_TITLE = 'Lumo'
  environment.DSH_CLIENT_COMMIT_HASH = git(source, ['rev-parse', 'HEAD']).trim()
  // A product build is custom, never the official profile that overwrites its title.
  const key = upstreamBuildKey(source, environment)
  const paths = manifests.flatMap(manifest => [`${dirname(manifest)}/lib`, `${dirname(manifest)}/bin`]).concat('apps/web/dist', 'apps/desktop/dist')
  const required = ['apps/cli/lib/bin.js', 'apps/web/dist/index.html', 'apps/web/dist/manifest.webmanifest',
    'packages/bundle/web-app/lib/index.js', 'packages/bundle/web-app/lib/startup.js',
    'packages/api/workspace-files/lib/typert.remote-client.d.ts']
  try {
    const result = reuseOrBuild({ stage, key, paths, required,
      build() {
        // A single native build replaces the old tsc --force/tsdown/Vite pipeline.
        stageSources(source, stage, files)
        projectBuildDependencies(source, stage, manifests)
        // Dependencies were projected from the installed upstream workspace.
        // pnpm 11 otherwise auto-installs before `run`/`exec`, relinking them.
        const env = { ...process.env, ...environment, PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'false', pnpm_config_verify_deps_before_run: 'false', GIT_CEILING_DIRECTORIES: dirname(stage) }
        delete env.DSH_BUILD_CLIENT_PROFILE
        const child = spawnSync(process.platform === 'win32' ? 'corepack.cmd' : 'corepack', ['pnpm', 'run', 'build', '--scope', 'artifacts', '--serial'], {
          cwd: stage, env, stdio: 'inherit', ...(process.platform === 'win32' ? { shell: true } : {}),
        })
        if (child.error) throw child.error
        if (child.status !== 0) throw new Error(`Official upstream build failed: ${child.status ?? child.signal}`)
      },
      finalize() {
        projectBuildDependencies(source, stage, manifests)
        brandWebBuild(stage)
      },
    })
    // Platform link: dependencies and repository previews consume these ignored
    // outputs. Copy artifacts only; never source or dependency directories.
    projectPreviewLibraries(source, stage)
    projectPreviewFrontend(source, stage)
    return { ...result, stage }
  } finally { assertPristineProductSource(source) }
}
