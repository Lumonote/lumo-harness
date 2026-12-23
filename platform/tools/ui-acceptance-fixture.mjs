import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fixtureBootstrapEntries, fixtureHostResources, primitiveId } from './fixtures/ui-host-resources.mjs'
import { parseAcceptanceOptions, runUIAcceptance } from './ui-acceptance.mjs'
import { fixtureResponse } from './fixtures/ui-acceptance-data.mjs'
import uiBuildConfigs from '../dsh-plugins/lumo-ui/tsdown.config.ts'
import { handleDocumentEditorAsset } from '../dsh-plugins/lumo-ui/src/document-editor-assets.ts'

const here = dirname(fileURLToPath(import.meta.url))
const upstream = createRequire(resolve(here, '../../deepseek-harness/package.json'))
const reactRequire = createRequire(resolve(here, '../../deepseek-harness/packages/client/ui-primitives/package.json'))
const buildRequire = createRequire(upstream.resolve('tsdown'))
const browserBuild = uiBuildConfigs.find(config => config.platform === 'browser')
const primitiveBridge = '\0lumo-fixture-primitives.cjs'

export { fixtureHostResources }

export async function buildUIAcceptanceFixtureClient({ onwarn } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'lumo-ui-fixture-'))
  try {
    const { rolldown } = await import(pathToFileURL(buildRequire.resolve('rolldown')).href)
    // Use the public entries emitted by build-client before the shell wraps
    // them in module factories. The loader must bootstrap itself.
    const boundaries = new Map([
      ...await fixtureBootstrapEntries(),
      ['@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client', resolve(here, '../dsh-plugins/lumo-ui/__tests__/fixtures/document-preview.ts')],
      [primitiveId, primitiveBridge],
      [primitiveId + '/client', primitiveBridge],
    ])
    const reactPaths = new Map()
    const bundle = await rolldown({
      input: resolve(here, 'fixtures/ui-acceptance-entry.tsx'),
      platform: 'browser',
      onwarn,
      resolve: { alias: browserBuild.alias },
      // Reuse the editor's production DEV flag. Unlike the shipped plugin,
      // this IIFE also bundles the host's Zustand, which checks MODE.
      transform: { jsx: 'react-jsx', define: {
        ...browserBuild.define,
        'import.meta.env.MODE': '"production"',
        'process.env.NODE_ENV': '"production"',
      } },
      // Match the shipped editor's CSS and async ESM/WASM boundaries. Bundling
      // its native font shaper into this synchronous IIFE would reject top-level await.
      plugins: [...browserBuild.plugins, {
        name: 'lumo-fixture-boundaries',
        resolveId: {
          filter: { id: /^(?:@deepseek-ai\/dsh-client-|react(?:-dom)?(?:\/|$))/u },
          handler(source) {
            if (source.startsWith('@')) return boundaries.get(source) ?? null
            if (!reactPaths.has(source)) reactPaths.set(source, reactRequire.resolve(source))
            return reactPaths.get(source)
          },
        },
        load: {
          filter: { id: /lumo-fixture-primitives\.cjs$/u },
          handler(id) { return id === primitiveBridge ? 'module.exports = window.__lumoFixturePrimitives' : null },
        },
      }],
    })
    try { await bundle.write({ file: join(directory, 'client.js'), format: 'iife', codeSplitting: false }) }
    finally { await bundle.close() }
    return await readFile(join(directory, 'client.js'))
  } finally { await rm(directory, { recursive: true, force: true }) }
}

export async function startUIAcceptanceFixture({ mode = 'cluster', responseFor = fixtureResponse } = {}) {
  if (!['local', 'standalone', 'cluster'].includes(mode)) throw Error('Unknown fixture deployment mode')
  const script = await buildUIAcceptanceFixtureClient()
  const logo = await readFile(resolve(here, '../desktop-assets/lumo-logo.png'))
  const { theme, primitives, assets } = await fixtureHostResources()
  const streams = new Set()
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://fixture.invalid').pathname
    if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405); response.end(); return }
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Lumo-Acceptance-Fixture', 'source-workbench-read-only')
    if (path.startsWith('/plugins/')) {
      const asset = assets.get(path)
      if (!asset) { response.writeHead(404); response.end(); return }
      response.setHeader('Content-Type', asset.type)
      response.setHeader('X-Content-Type-Options', 'nosniff')
      response.end(request.method === 'HEAD' ? undefined : asset.body)
      return
    }
    if (handleDocumentEditorAsset(request, response)) return
    if (path === '/branding/logo.png') { response.setHeader('Content-Type', 'image/png'); response.end(logo); return }
    if (path === '/client.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(script); return }
    if (path === '/' || path === '/index.html') { response.setHeader('Content-Type', 'text/html'); response.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lumo isolated UI acceptance</title><style data-fixture-host-theme>${theme}</style><style data-fixture-host-primitives>${primitives}</style><body data-ds-dark-theme style="margin:0"><div id="root"></div><script src="/client.js"></script></body></html>`); return }
    const fixture = responseFor(new URL(request.url, 'http://fixture.invalid'), mode)
    if (fixture.eventStream !== undefined) {
      response.writeHead(fixture.status, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' })
      if (request.method === 'HEAD') { response.end(); return }
      // Keep the empty stream open: ending it would manufacture a disconnect
      // notice in clients that correctly retry interrupted event streams.
      streams.add(response)
      response.once('close', () => streams.delete(response))
      response.write(fixture.eventStream)
      return
    }
    response.setHeader('Content-Type', 'application/json')
    response.writeHead(fixture.status); response.end(JSON.stringify(fixture.body))
  })
  await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveListen) })
  return { baseURL: `http://127.0.0.1:${server.address().port}/`, async close() {
    for (const response of streams) response.end()
    await new Promise((done, reject) => server.close(error => error ? reject(error) : done()))
  } }
}

/** Run and close the isolated source fixture in one process, including failures. */
export async function runUIAcceptanceFixture(options, dependencies) {
  const fixture = await startUIAcceptanceFixture({ mode: options.fixtureMode })
  try { return await runUIAcceptance({ ...options, baseURL: fixture.baseURL, sourceFixture: true }, dependencies) }
  finally { await fixture.close() }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    const modeIndex = args.indexOf('--fixture-mode')
    const fixtureMode = modeIndex < 0 ? 'cluster' : args.splice(modeIndex, 2)[1]
    if (!['local', 'standalone', 'cluster'].includes(fixtureMode)) throw Error('Expected --fixture-mode local|standalone|cluster')
    if (args.length) {
      if (args.includes('--base-url') || args.includes('--storage-state')) throw Error('Fixture accepts only --output <new directory> [--headless]; deployment URLs and credentials belong to ui-acceptance.mjs')
      const options = parseAcceptanceOptions(['--base-url', 'http://fixture.invalid/', ...args])
      console.log(JSON.stringify(await runUIAcceptanceFixture({ ...options, fixtureMode }), null, 2))
    } else {
      const fixture = await startUIAcceptanceFixture({ mode: fixtureMode })
      console.log(fixture.baseURL)
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await fixture.close(); process.exit(0) })
    }
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 }
}
