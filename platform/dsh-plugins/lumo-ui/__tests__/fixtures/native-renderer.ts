import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import * as cordis from '@deepseek-ai/cordis'
import type * as Renderer from '@deepseek-ai/dsh-client-ui-renderer/client'

// The public /client entry is a browser module factory. Activate that artifact
// just as the host module loader does, rather than importing upstream internals.
function clientModule(file: string): unknown {
  const dependencies = createRequire(file)
  let exported: unknown
  runInNewContext(readFileSync(file, 'utf8'), {
    window: { __ModuleLoader__: { load(entry: { factory(require: (id: string) => unknown): unknown }) {
      exported = entry.factory(id => {
        if (id === '@deepseek-ai/cordis') return cordis
        if (id === '@deepseek-ai/dsh-client-ui-slots/client') return clientModule(dependencies.resolve(id))
        return dependencies(id)
      })
    } } }, console, setTimeout, clearTimeout, queueMicrotask,
  }, { filename: file })
  return exported
}

export function nativeRenderer(): typeof Renderer {
  const file = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-client-ui-renderer/client')
  const exported = clientModule(file) as typeof Renderer | undefined
  if (!exported?.SlotRegistry) throw new Error('Native renderer public client artifact is unavailable; build upstream client bundles first')
  return exported
}
