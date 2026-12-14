import { describe, expect, it } from 'vitest'
import { overriddenPackageDirectories } from '../apply.mjs'
import { auditOverlayEffects, overlayInventory, validateOverlayInventory } from '../inventory.mjs'

describe('overlay debt inventory', () => {
  it('covers all four build package scopes with explicit removal criteria', () => {
    expect(overriddenPackageDirectories).toHaveLength(4)
    expect(() => validateOverlayInventory(overriddenPackageDirectories)).not.toThrow()
    expect(overlayInventory.rootFiles.map(item => item.path)).toEqual([])
    expect(() => validateOverlayInventory([...overriddenPackageDirectories, 'packages/hidden'])).toThrow('differs')
  })
  it('audits byte changes including additions, and excludes read-only native boot files', () => {
    const before = new Map<string, Buffer>(), after = new Map<string, Buffer>()
    for (const item of overlayInventory.packages) {
      for (const file of item.files) {
        const path = `${item.path}/${file}`
        before.set(path, Buffer.from('original'))
        after.set(path, Buffer.from(item.mode === 'rewrite' ? 'changed' : 'original'))
      }
      for (const file of item.addedFiles ?? []) after.set(`${item.path}/${file}`, Buffer.from('new'))
    }
    before.set('tsdown.config.ts', Buffer.from('original')); after.set('tsdown.config.ts', Buffer.from('original'))
    const report = auditOverlayEffects(before, after)
    expect(report.packageCount).toBe(4)
    expect(report.unchangedCompatibilityPackages).toEqual([])
    for (const directory of ['packages/client/modules', 'packages/client/web']) expect(overriddenPackageDirectories).not.toContain(directory)
    after.set('packages/unlisted/src/index.ts', Buffer.from('surprise'))
    expect(() => auditOverlayEffects(before, after)).toThrow('Undocumented overlay change')
    after.delete('packages/unlisted/src/index.ts'); after.set('tsdown.config.ts', Buffer.from('changed'))
    expect(() => auditOverlayEffects(before, after)).toThrow('Undocumented overlay change')
  })
})
