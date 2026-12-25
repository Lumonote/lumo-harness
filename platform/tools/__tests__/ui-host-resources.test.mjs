import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fixtureBootstrapEntries, fixtureHostResources, primitiveId } from '../fixtures/ui-host-resources.mjs'

const prefix = 'plugins/' + primitiveId + '/'
const font = 'assets/vendor/katex/dist/fonts/KaTeX_Main-Regular-LongHash_987xz.woff2'
const register = fields => `window.__ModuleLoader__.load({id:"${primitiveId}",${fields}});\n`
const chunk = (name, deps = []) => register(`chunk:"${name}", deps:${JSON.stringify(deps)}, factory:() => {}`)

async function packages(t, { script = '', css = '"body{}"', deps = [], inline = '' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'lumo-host-resources-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  async function put(file, body) {
    const path = join(root, file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, body)
  }
  for (const name of ['ui-theme', 'ui-primitives']) {
    const id = '@deepseek-ai/dsh-client-' + name
    const path = './lib/entry.abc.mjs'
    const entry = id === primitiveId ? { default: path } : path
    await put(name + '/package.json', JSON.stringify({ name: id, version: '1.2.3', exports: { './client': entry } }))
    await put(name + '/' + path, id === primitiveId
      ? inline + register(`deps:${JSON.stringify(deps)}, factory:req => { ${script} }, meta:() => ({stylesheets:{main:{text:ctx => ${css}}}})`)
      : `window.__ModuleLoader__.load({id:"${id}", factory:() => {}, meta:() => ({stylesheets:{theme:{text:() => ":root{}"}}})})`)
  }
  return { root, lib: (name, body) => put('ui-primitives/lib/' + name, body) }
}

test('bootstrap entries follow the declared public type location and reject paths outside lib', async t => {
  const { root } = await packages(t)
  const entry = (name, key, types) => writeFile(join(root, name, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-client-' + name, exports: { [key]: { types } },
  }))
  for (const [name, key] of [['modules', './client'], ['store', '.']]) {
    await mkdir(join(root, name, 'lib', 'declarations'), { recursive: true })
    await entry(name, key, './lib/declarations/renamed.d.ts')
    await writeFile(join(root, name, 'lib', 'declarations', 'renamed.js'), 'export {}')
  }
  const entries = await fixtureBootstrapEntries(root)
  assert.deepEqual(entries.map(([id]) => id), ['@deepseek-ai/dsh-client-modules/client', '@deepseek-ai/dsh-client-store'])
  for (const [, path] of entries) assert.ok(path.endsWith(join('lib', 'declarations', 'renamed.js')))
  await entry('modules', './client', './lib/../private.d.ts')
  await assert.rejects(fixtureBootstrapEntries(root), /dsh-client-modules.*公开类型入口/u)
})

test('manifest exports and module registrations select only reachable chunks, including cycles, inline and preload dependencies', async t => {
  const { root, lib } = await packages(t, {
    script: `
      throw Error('native factory must not run')
      const decoy = "./client.unused.js"
      // req.async("./client.stale.js")
      unrelated.async("./client.unrelated.js")
      req['async']('./client.a.js', { deps: ['./client.b.js'] })
    `,
    deps: ['./client.inline.js'],
    inline: chunk('client.inline.js'),
    css: 'ctx.asset(' + JSON.stringify(prefix + font) + ')',
  })
  await lib('client.a.js', chunk('client.a.js', ['./client.c.js']))
  await lib('client.b.js', chunk('client.b.js'))
  await lib('client.c.js', chunk('client.c.js', ['./client.a.js']))
  await lib('client.unused.js', chunk('client.unused.js'))
  await lib(font, 'wOF2 mock font')
  const { assets, theme, primitives } = await fixtureHostResources(root)
  assert.equal(theme, ':root{}')
  assert.equal(primitives, prefix + font)
  assert.deepEqual([...assets.keys()].sort(), [font, 'client.a.js', 'client.b.js', 'client.c.js', 'client.js'].map(path => '/' + prefix + path))
})

test('a missing file or a mismatched registration names the incompatible package, resource and expected pin', async t => {
  const { root, lib } = await packages(t, { deps: ['./client.missing.js'] })
  await assert.rejects(fixtureHostResources(root), /ui-primitives@1\.2\.3.*client\.missing\.js.*dsh-pin\.json/u)
  await lib('client.missing.js', chunk('client.wrong.js'))
  await assert.rejects(fixtureHostResources(root), /未注册 client\.missing\.js/u)
})

test('unsupported dynamic requests and traversal fail before any file can be exposed', async t => {
  for (const specifier of ['variable', '"./client.bad/../evil.js"', '"./client.fake.js.map"', '"/client.foreign.js"']) {
    const { root } = await packages(t, { script: `req.async(${specifier})` })
    await assert.rejects(fixtureHostResources(root), /分包路径/u)
  }
})

test('stylesheet paths must be package-owned KaTeX fonts with valid signatures and no symlinked parent', async t => {
  for (const reference of [prefix + font + '?query', prefix + 'assets/../' + font, 'plugins/other/' + font]) {
    const { root } = await packages(t, { css: 'ctx.asset(' + JSON.stringify(reference) + ')' })
    await assert.rejects(fixtureHostResources(root), /未授权的样式资源/u)
  }
  const { root, lib } = await packages(t, { css: 'ctx.asset(' + JSON.stringify(prefix + font) + ')' })
  await lib('other/' + font, 'wOF2 mock')
  await symlink(join(root, 'ui-primitives/lib/other/assets'), join(root, 'ui-primitives/lib/assets'), 'junction')
  await assert.rejects(fixtureHostResources(root), /包内普通文件/u)
  const bad = await packages(t, { css: 'ctx.asset(' + JSON.stringify(prefix + font) + ')' })
  await bad.lib(font, 'not-a-font')
  await assert.rejects(fixtureHostResources(bad.root), /无效的 WOFF2/u)
})
