import { createRoot } from 'react-dom/client'
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'
import { LumoOverlay } from '../../dsh-plugins/lumo-ui/src/client/index.tsx'

// The native renderer normally materializes these resources. Use exactly the
// compiled class maps and styles that the imported primitive components own.
const manifest = (primitives as unknown as { __$dsh_client_module_manifest: { meta(): { stylesheets: Record<string, { text(context: { asset(reference: unknown): never }): string }> } } }).__$dsh_client_module_manifest
if (!manifest?.meta || !primitives.ICON_SYMBOLS || !Object.keys(manifest.meta().stylesheets ?? {}).length) throw Error('隔离 UI 验收缺少兼容的原生导出或样式 manifest；请按 platform/dsh-pin.json 准备兼容上游构建')
const nativeStyle = document.createElement('style')
nativeStyle.dataset.fixtureHostPrimitives = ''
nativeStyle.textContent = Object.values(manifest.meta().stylesheets).map(stylesheet => stylesheet.text({ asset() { throw Error('Unexpected primitive asset dependency in UI fixture') } })).join('\n')
document.head.insertBefore(nativeStyle, document.querySelector('style[data-lumo]'))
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
