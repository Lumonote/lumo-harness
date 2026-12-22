import * as React from 'react'
import * as jsx from 'react/jsx-runtime'
import * as ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import { ClientModuleSystem, type ClientModuleLoaderTarget } from '@deepseek-ai/dsh-client-modules/client'
import * as store from '@deepseek-ai/dsh-client-store'

// Use the pinned loader to resolve the native bundle's synchronous chunks,
// lazy syntax grammars, shared React runtime and Zustand store.
async function mount() {
  const id = '@deepseek-ai/dsh-client-ui-primitives'
  const registrationTarget: ClientModuleLoaderTarget = {
    mode: 'queue', pendingQueue: [],
    load(record) { this.pendingQueue.push(record) },
    create() { throw Error('Fixture module system already started') },
  }
  Object.assign(window, { __ModuleLoader__: registrationTarget })
  const modules = new ClientModuleSystem({
    manifest: { rev: 'fixture', plugins: [], modules: [{
      id, inject: [], external: [], rev: 'fixture', isolation: { script: false, style: false },
      initialUrl: '/plugins/' + id + '/client.js', url: '/plugins/??' + id + '/client.js&rev=fixture',
    }] },
    registrationTarget,
    bootstrapModule: { id: '@deepseek-ai/dsh-client-modules', exports: { ClientModuleSystem } },
    staticModules: [
      { id: 'react', factory: () => React },
      { id: 'react/jsx-runtime', factory: () => jsx },
      { id: 'react-dom', factory: () => ReactDOM },
      { id: '@deepseek-ai/dsh-client-store', factory: () => store },
    ],
  })
  const primitives = await modules.import(id) as typeof import('@deepseek-ai/dsh-client-ui-primitives')
  if (!primitives.ICON_SYMBOLS || !primitives.Button || !primitives.MarkdownText || !primitives.UserMessageBubble || !primitives.Tooltip || !primitives.StateDot) throw Error('隔离 UI 验收缺少兼容的原生导出')
  Object.assign(window, { __lumoFixturePrimitives: primitives })
  const { LumoOverlay } = await import('../../dsh-plugins/lumo-ui/src/client/index.tsx')

  // Use artwork exported by that same built primitive bundle, never an installer
  // from a potentially newer upstream source checkout with a different API face.
  const svgNamespace = 'http://www.w3.org/2000/svg', sprite = document.createElementNS(svgNamespace, 'svg')
  sprite.setAttribute('aria-hidden', 'true'); sprite.setAttribute('data-dsh-icon-sprite', '')
  sprite.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden'
  for (const [id, markup] of Object.entries(primitives.ICON_SYMBOLS)) {
    const root = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement
    const symbol = document.createElementNS(svgNamespace, 'symbol')
    for (const { name, value } of root.attributes) if (!['width', 'height', 'xmlns', 'class', 'aria-hidden'].includes(name)) symbol.setAttribute(name, value)
    symbol.id = id; symbol.append(...[...root.childNodes].map(node => document.importNode(node, true))); sprite.append(symbol)
  }
  document.body.prepend(sprite)

  // The real workbench source and stylesheet run in a browser. Only the host shell,
  // API data and PDF/Excel viewer boundary are fixtures; no model or service runs.
  createRoot(document.getElementById('root')!).render(<>
    <main aria-label="隔离验收宿主"><h1>Lumo UI acceptance fixture</h1><p>Self-owned, read-only browser fixture.</p></main>
    <LumoOverlay {...({} as Parameters<typeof LumoOverlay>[0])} />
  </>)
}
void mount()
