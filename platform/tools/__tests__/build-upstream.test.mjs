import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync, symlinkSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { projectBuildDependencies, reuseOrBuild, upstreamBuildKey } from '../../desktop/build-upstream.mjs'

const roots = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture() {
  const stage = mkdtempSync(resolve(tmpdir(), 'lumo-build-cache-'))
  roots.push(stage)
  let builds = 0
  const options = { stage, key: 'revision-one', paths: ['lib'], required: ['lib/index.js'], build() {
    builds++
    mkdirSync(resolve(stage, 'lib'), { recursive: true })
    writeFileSync(resolve(stage, 'lib/index.js'), 'export const ready = true')
  } }
  return { stage, options, builds: () => builds }
}

test('preview and release reuse one verified native build, while Lumo finalization still runs', () => {
  const { stage, options, builds } = fixture()
  let artwork = 'first image'
  options.finalize = () => writeFileSync(resolve(stage, 'lib/artwork.png'), artwork)
  assert.equal(reuseOrBuild(options).reused, false)
  artwork = 'new image'
  assert.equal(reuseOrBuild(options).reused, true)
  assert.equal(readFileSync(resolve(stage, 'lib/artwork.png'), 'utf8'), artwork)
  assert.equal(reuseOrBuild(options).reused, true)
  assert.equal(builds(), 1)
})

test('changed native inputs, missing output and modified output each invalidate the cache', () => {
  const { stage, options, builds } = fixture()
  reuseOrBuild(options)
  options.key = 'revision-two'
  assert.equal(reuseOrBuild(options).reused, false)
  rmSync(resolve(stage, 'lib/index.js'))
  assert.equal(reuseOrBuild(options).reused, false)
  writeFileSync(resolve(stage, 'lib/index.js'), 'stale code')
  assert.equal(reuseOrBuild(options).reused, false)
  assert.equal(builds(), 4)
})

test('failed build, incomplete build and interrupted branding never leave a successful receipt', () => {
  const { stage, options } = fixture()
  reuseOrBuild(options)
  options.key = 'new'
  assert.throws(() => reuseOrBuild({ ...options, build() { throw Error('compiler failed') } }), /compiler failed/)
  assert.equal(existsSync(resolve(stage, '.lumo-upstream-build.json')), false)
  rmSync(resolve(stage, 'lib/index.js'))
  assert.throws(() => reuseOrBuild({ ...options, build() {} }), /required artifacts/)
  assert.equal(existsSync(resolve(stage, '.lumo-upstream-build.json')), false)
  assert.throws(() => reuseOrBuild({ ...options, finalize() { throw Error('branding failed') } }), /branding failed/)
  assert.equal(existsSync(resolve(stage, '.lumo-upstream-build.json')), false)
})

test('malformed receipts rebuild, and extra stale artifacts invalidate a previously verified set', () => {
  const { stage, options, builds } = fixture()
  writeFileSync(resolve(stage, '.lumo-upstream-build.json'), '{interrupted')
  reuseOrBuild(options)
  writeFileSync(resolve(stage, 'lib/orphan.js'), 'old')
  assert.equal(reuseOrBuild(options).reused, false)
  assert.equal(builds(), 2)
})

test('cache identity follows upstream commit, public environment and build recipe, not Lumo artwork', () => {
  const { stage } = fixture()
  const git = (...args) => execFileSync('git', ['-C', stage, ...args], { stdio: 'pipe' })
  git('init', '--quiet')
  writeFileSync(resolve(stage, 'package.json'), '{}')
  git('add', 'package.json')
  const commit = () => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'fixture')
  commit()
  const recipe = resolve(stage, 'build.mjs')
  writeFileSync(recipe, 'recipe one')
  const key = () => upstreamBuildKey(stage, { DSH_CLIENT_TITLE: 'Lumo' }, [recipe])
  const original = key()
  writeFileSync(resolve(stage, 'image.png'), 'new art')
  assert.equal(key(), original)
  assert.notEqual(upstreamBuildKey(stage, { DSH_CLIENT_TITLE: 'other' }, [recipe]), original)
  writeFileSync(recipe, 'recipe two')
  assert.notEqual(key(), original)
  const updated = key()
  writeFileSync(resolve(stage, 'package.json'), '{"version":"2.0.0"}')
  git('add', 'package.json'); commit()
  assert.notEqual(key(), updated)
})

test('native pnpm receives private module directories with workspace links inside the build stage', () => {
  const { stage: root } = fixture()
  const source = resolve(root, 'source'), stage = resolve(root, 'stage'), external = resolve(root, 'installed-package')
  for (const dir of [external, resolve(source, 'packages/a/node_modules/@test'), resolve(source, 'packages/b'), resolve(source, 'node_modules/.bin'), resolve(stage, 'packages/a'), resolve(stage, 'packages/b')]) mkdirSync(dir, { recursive: true })
  for (const dir of [source, resolve(source, 'packages/a'), resolve(source, 'packages/b')]) writeFileSync(resolve(dir, 'package.json'), '{}')
  writeFileSync(resolve(source, 'node_modules/.bin/compiler'), '#!/bin/sh\nexit 0')
  writeFileSync(resolve(source, 'node_modules/.modules.yaml'), 'private state')
  symlinkSync(resolve(source, 'packages/b'), resolve(source, 'packages/a/node_modules/@test/b'))
  symlinkSync(external, resolve(source, 'node_modules/tool'))
  const manifests = ['package.json', 'packages/a/package.json', 'packages/b/package.json']
  projectBuildDependencies(source, stage, manifests)
  projectBuildDependencies(source, stage, manifests)
  assert.equal(lstatSync(resolve(stage, 'node_modules')).isSymbolicLink(), false)
  assert.equal(realpathSync(resolve(stage, 'packages/a/node_modules/@test/b')), realpathSync(resolve(stage, 'packages/b')))
  assert.equal(realpathSync(resolve(stage, 'node_modules/tool')), realpathSync(external))
  assert.equal(existsSync(resolve(stage, 'node_modules/.modules.yaml')), false)
  writeFileSync(resolve(stage, 'node_modules/.bin/compiler'), 'new wrapper')
  assert.equal(readFileSync(resolve(source, 'node_modules/.bin/compiler'), 'utf8'), '#!/bin/sh\nexit 0')
})
