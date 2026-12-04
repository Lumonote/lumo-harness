// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import bundles from '../tsdown.config.ts'

afterEach(() => { document.head.querySelectorAll('style[data-library-style-test]').forEach(node => node.remove()); document.body.replaceChildren() })
it('emits the complete official Word stylesheet and lays out the toolbar as a flex row', () => {
  const importer = resolve(import.meta.dirname, '../src/client/library-format-editors.tsx')
  const imports = [...readFileSync(importer, 'utf8').matchAll(/^import ['"]([^'"]+\.css)['"]/gmu)].map(match => match[1]!)
  const plugin = bundles.flatMap(bundle => bundle.plugins).find(value => value.name === 'lumo-css-inline')
  if (!plugin || !('resolveId' in plugin) || !('load' in plugin)) throw new Error('CSS bundler not configured')
  const emitted: string[] = []
  for (const source of imports) {
    const resolved = plugin.resolveId(source, importer)
    if (!resolved) throw new Error(`CSS dependency not resolved: ${source}`)
    const javascript = plugin.load(resolved)
    if (!javascript) throw new Error(`CSS dependency not emitted: ${source}`)
    // Execute the real emitted module, then inspect the style it gives the browser.
    new Function('document', javascript.replace('export default {};', ''))({
      createElement: () => ({ dataset: {}, textContent: '' }),
      head: { appendChild: (node: { textContent: string }) => emitted.push(node.textContent) },
    })
  }
  expect(emitted.join('\n')).toContain('.docx-toolbar{display:flex')
  expect(emitted.join('\n')).not.toMatch(/@import\s/u)
  for (const css of emitted) { const style = document.createElement('style'); style.dataset.libraryStyleTest = 'true'; style.textContent = css; document.head.appendChild(style) }
  const host = document.createElement('div'); host.className = 'docx-editor'
  host.innerHTML = '<div class="docx-toolbar" role="toolbar"><button>Bold</button><button>Italic</button></div>'
  document.body.appendChild(host)
  const toolbar = window.getComputedStyle(host.firstElementChild!)
  expect(toolbar.display).toBe('flex')
  expect(toolbar.flexWrap).toBe('wrap')
  expect(toolbar.alignItems).toBe('center')
})
