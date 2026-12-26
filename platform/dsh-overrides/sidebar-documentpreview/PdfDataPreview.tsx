/** Present library-owned bytes through DSH's existing tab PDF renderer. */
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit/client'
import { LazyPdfBody } from './pdf/LazyPdfBody.tsx'
import type { PdfBodyInjected, PdfBodyProps } from './pdf/pdf.tsx'
import { zh } from './pdf/locales.ts'
import { createPdfStore, type PdfState } from './pdf/store.ts'
import { ZoomViewport, zoomSurfaceClass } from './zoom/ZoomViewport.tsx'

const tabId = 'lumo-library-preview' as TabId
type RendererInputs = PdfBodyInjected & Pick<PdfBodyProps, 'content' | 'scrollportRef' | 'useTabInfo' | 'useStore' | 'actions' | 't'>
// The pinned renderer needs the surface class. Later renderers style their own pages.
const viewport = { retainTab: () => {}, ZoomViewport, zoomSurfaceClass }

function translatePdf(key: string, variables?: Readonly<Record<string, string | number>>): string {
  let value = zh[key as keyof typeof zh] ?? key
  for (const [name, replacement] of Object.entries(variables ?? {})) value = value.replaceAll(`{${name}}`, String(replacement))
  return value
}

function createPreview(data: Uint8Array<ArrayBuffer>) {
  const lifetime = new AbortController()
  // Keep the renderer and its native state model together (page vs. position and failed pages).
  const store = createPdfStore().create()
  function useStore<Selection>(select: (state: PdfState) => Selection): Selection {
    return select(useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot))
  }
  const useTabInfo = (() => ({ tab: { id: tabId, signal: lifetime.signal } })) as PdfBodyProps['useTabInfo']
  const props: RendererInputs = {
    ...viewport, content: { kind: 'bytes', data }, scrollportRef: () => {},
    useTabInfo, useStore, actions: store.actions, t: translatePdf as PdfBodyProps['t'],
  }
  return { data, lifetime, props }
}

/** Render authorized application-owned PDF bytes with DSH's native PDF reader. */
export function PdfDataPreview({ data }: { readonly data: Uint8Array<ArrayBuffer> }): ReactNode {
  const [preview, setPreview] = useState<ReturnType<typeof createPreview>>()
  useEffect(() => {
    const next = createPreview(data)
    setPreview(next)
    return () => next.lifetime.abort()
  }, [data])
  if (preview?.data !== data) return null
  // PdfBody also receives session hooks as a DSH slot, but its renderer does
  // not read them. This standalone preview supplies the exact renderer inputs.
  return <LazyPdfBody {...preview.props as PdfBodyProps} />
}
