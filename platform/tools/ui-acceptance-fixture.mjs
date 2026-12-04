import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseAcceptanceOptions, runUIAcceptance } from './ui-acceptance.mjs'
import { fixtureResponse } from './fixtures/ui-acceptance-data.mjs'
import uiBuildConfigs from '../dsh-plugins/lumo-ui/tsdown.config.ts'
import { handleDocumentEditorAsset } from '../dsh-plugins/lumo-ui/src/document-editor-assets.ts'

const here = dirname(fileURLToPath(import.meta.url))
const upstream = createRequire(resolve(here, '../../deepseek-harness/package.json'))
const reactRequire = createRequire(upstream.resolve('react', { paths: [resolve(here, '../../deepseek-harness/packages/client/ui-jobs')] }))
const buildRequire = createRequire(upstream.resolve('tsdown'))
const browserBuild = uiBuildConfigs.find(config => config.platform === 'browser')

export async function buildUIAcceptanceFixtureClient() {
  const directory = await mkdtemp(join(tmpdir(), 'lumo-ui-fixture-'))
  try {
    const { rolldown } = await import(pathToFileURL(buildRequire.resolve('rolldown')).href)
    const bundle = await rolldown({
      input: resolve(here, 'fixtures/ui-acceptance-entry.tsx'),
      platform: 'browser',
      resolve: { alias: browserBuild.alias },
      transform: { jsx: 'react-jsx', define: { 'process.env.NODE_ENV': '"production"' } },
      // Match the shipped editor's CSS and async ESM/WASM boundaries. Bundling
      // its native font shaper into this synchronous IIFE would reject top-level await.
      plugins: [...browserBuild.plugins, {
        name: 'lumo-fixture-boundaries',
        resolveId(source) {
          if (source === '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client') return resolve(here, '../dsh-plugins/lumo-ui/__tests__/fixtures/document-preview.ts')
          if (/^react(?:-dom)?(?:\/|$)/u.test(source)) return reactRequire.resolve(source)
          return null
        },
      }],
    })
    try { await bundle.write({ file: join(directory, 'client.js'), format: 'iife' }) }
    finally { await bundle.close() }
    return await readFile(join(directory, 'client.js'))
  } finally { await rm(directory, { recursive: true, force: true }) }
}

export async function startUIAcceptanceFixture({ mode = 'cluster' } = {}) {
  if (!['local', 'standalone', 'cluster'].includes(mode)) throw Error('Unknown fixture deployment mode')
  const script = await buildUIAcceptanceFixtureClient()
  const logo = await readFile(resolve(here, '../desktop-assets/lumo-logo.png'))
  // The prebuilt primitive bundle contains CSS-module class maps but the host
  // normally supplies the matching stylesheet. Keep the isolated fixture
  // visually representative without changing the production style contract.
  const primitiveButtonStyle = `
.lumo-workbench button[class*="_button"] { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 4px; border: 0; border-radius: var(--lumo-radius-sm, 8px); cursor: pointer; font: inherit; font-size: 14px; line-height: 22px; color: var(--lumo-ink, #eef3f6); background: transparent; padding: 0 14px; }
.lumo-workbench button[class*="_button"]:disabled { cursor: not-allowed; opacity: .4; }
.lumo-workbench button[class*="_md"] { height: 36px; }
.lumo-workbench button[class*="_sm"] { height: 28px; padding: 0 10px; border-radius: var(--lumo-radius-sm, 8px); font-size: 12px; line-height: 18px; }
.lumo-workbench button[class*="_primary"] { background: var(--lumo-accent, #ff914d); color: var(--lumo-bg, #111318); }
.lumo-workbench button[class*="_outline"] { border: 1px solid var(--lumo-line-strong, #3a4650); background: transparent; }
.lumo-workbench button[class*="_toolbar"] { background: var(--lumo-panel-raised, #1a222a); }
`
  const streams = new Set()
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://fixture.invalid').pathname
    if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405); response.end(); return }
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Lumo-Acceptance-Fixture', 'source-workbench-read-only')
    if (handleDocumentEditorAsset(request, response)) return
    if (path === '/branding/logo.png') { response.setHeader('Content-Type', 'image/png'); response.end(logo); return }
    if (path === '/client.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(script); return }
    if (path === '/' || path === '/index.html') { response.setHeader('Content-Type', 'text/html'); response.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lumo isolated UI acceptance</title><style>${primitiveButtonStyle}</style><body style="margin:0"><div id="root"></div><script src="/client.js"></script></body></html>`); return }
    const fixture = fixtureResponse(new URL(request.url, 'http://fixture.invalid'), mode)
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
  try { return await runUIAcceptance({ ...options, baseURL: fixture.baseURL }, dependencies) }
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
