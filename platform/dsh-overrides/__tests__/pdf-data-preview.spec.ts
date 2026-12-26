import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { expect, it } from 'vitest'

// The overlay is copied into the document plugin before compilation. Type-check it against
// both viewer contracts, even when CI has checked out only one version of DSH.
it('binds the native PDF store for both page and position-based renderers', () => {
  const root = mkdtempSync(join(tmpdir(), 'lumo-pdf-contract-'))
  try {
    const dock = join(root, 'dock.d.ts')
    writeFileSync(dock, "declare module '@deepseek-ai/dsh-client-ui-dockkit/client' { export type TabId = string }")
    const inputs = [dock]
    for (const legacy of [true, false]) {
      const dir = join(root, legacy ? 'page' : 'position')
      mkdirSync(join(dir, 'pdf'), { recursive: true })
      mkdirSync(join(dir, 'zoom'))
      const source = join(dir, 'PdfDataPreview.tsx')
      copyFileSync(new URL('../sidebar-documentpreview/PdfDataPreview.tsx', import.meta.url), source)
      inputs.push(source)
      writeFileSync(join(dir, 'zoom/ZoomViewport.d.ts'), 'export const ZoomViewport: () => null, zoomSurfaceClass: string')
      writeFileSync(join(dir, 'pdf/locales.d.ts'), 'export const zh: Record<string, string>')
      writeFileSync(join(dir, 'pdf/LazyPdfBody.d.ts'), "export function LazyPdfBody(props: import('./pdf').PdfBodyProps): null")
      writeFileSync(join(dir, 'pdf/store.d.ts'), `
        type Position = { page: number; top?: number; left?: number }
        export type PdfView = ${legacy ? '{ page: number }' : '{ position: Position; failedPages?: number[] }'}
        export type PdfState = { byTab: Record<string, PdfView> }
        export type Actions = {
          zoom(id: string, zoom: number): void
          forget(id: string): void
          ${legacy ? 'page(id: string, page: number): void' : `
          position(id: string, position: Position): void
          failPage(id: string, page: number): void
          clearFailedPages(id: string): void`}
        }
        export function createPdfStore(): { create(): {
          getSnapshot(): PdfState
          subscribe(fn: () => void): () => void
          actions: Actions
        } }
      `)
      writeFileSync(join(dir, 'pdf/pdf.d.ts'), `
        import type { Actions, PdfState } from './store'
        export interface PdfBodyInjected {
          retainTab(id: string, signal: AbortSignal): void
          ZoomViewport: () => null
          ${legacy ? 'zoomSurfaceClass: string' : ''}
        }
        export interface PdfBodyProps extends PdfBodyInjected {
          content: { kind: 'bytes'; data: Uint8Array<ArrayBuffer> }
          scrollportRef(): void
          useTabInfo(): { tab: { id: string; signal: AbortSignal } }
          useStore<T>(select: (s: PdfState) => T): T
          actions: Actions
          t(key: string): string
          wrap: boolean
        }
      `)
    }
    const react = fileURLToPath(new URL('../../dsh-plugins/lumo-ui/node_modules/@types/react', import.meta.url))
    const program = ts.createProgram(inputs, {
      strict: true, noEmit: true, skipLibCheck: true, types: [], allowImportingTsExtensions: true,
      target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
      jsx: ts.JsxEmit.ReactJSX, paths: { react: [join(react, 'index.d.ts')], 'react/*': [join(react, '*.d.ts')] },
    })
    expect(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 30_000)
