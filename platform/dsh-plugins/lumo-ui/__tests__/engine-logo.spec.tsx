// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EngineLogo } from '../src/client/engine-logo.tsx'
import { BUILTIN_ENGINES } from '../../acp-engines/src/registry.ts'

let container: HTMLDivElement, root: Root
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); container = document.createElement('div'); document.body.append(container); root = createRoot(container) })
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

describe('every registered tool has its own mark', () => {
  it('never falls back to the generic terminal glyph', async () => {
    await act(async () => root.render(<>{BUILTIN_ENGINES.map(engine => <EngineLogo key={engine.id} engineId={engine.id} />)}</>))
    const marks = [...container.querySelectorAll('[data-engine-logo]')]
    expect(marks).toHaveLength(BUILTIN_ENGINES.length)
    expect(marks.map(mark => mark.getAttribute('data-engine-logo'))).not.toContain('generic')
    for (const mark of marks) expect(mark.querySelector('img, .lumo-engine-logo-mask, .lumo-engine-logo-tile, svg')).not.toBeNull()
  })

  it('gives engines without a vendored brand a stable, distinct tile', async () => {
    await act(async () => root.render(<><EngineLogo engineId="zcode" /><EngineLogo engineId="zcode" /><EngineLogo engineId="future-tool" /></>))
    const tiles = [...container.querySelectorAll('.lumo-engine-logo-tile')]
    expect(tiles).toHaveLength(3)
    expect(tiles[0]!.textContent).toBe('Z'); expect(tiles[1]!.textContent).toBe('Z')
    expect(tiles[0]!.getAttribute('style')).toBe(tiles[1]!.getAttribute('style'))
    expect(tiles[2]!.textContent).toBe('FT')
    expect(tiles[0]!.getAttribute('style')).not.toBe(tiles[2]!.getAttribute('style'))
  })
})
