import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const stylesheet = ['lumo.css','workbench-collaboration.css','workbench-pages.css'].map(name => readFileSync(new URL('../src/client/' + name, import.meta.url), 'utf8')).join('\n')

describe('Lumo plugin theme contract', () => {
  it('resolves host colors inside the native room panel and conversation list, below body', () => {
    const colorRule = stylesheet.split('--lumo-bg: var(--dsw-alias-bg-base')[0]!.split('}').at(-1)!
    expect(colorRule).toContain('.lumo-native-agent-panel')
    expect(colorRule).toContain('.lumo-conversation-catalog')
  })

  it('consumes shared DSW tokens with a safe neutral fallback', () => {
    expect(stylesheet).toContain('--dsw-alias-brand-primary')
    expect(stylesheet).toContain('--dsw-specific-sidebar-fill')
    expect(stylesheet).toContain(':root, .lumo-click-spark')
    expect(stylesheet).toContain('--lumo-accent-80')
  })

  it('does not reintroduce the former green product accent', () => {
    expect(stylesheet).not.toContain('#42c8a6')
    expect(stylesheet).not.toContain('#43c8a5')
    expect(stylesheet).not.toContain('rgba(114, 227, 196')
    expect(stylesheet).not.toContain('#f1fffc')
  })
})
