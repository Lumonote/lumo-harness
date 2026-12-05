import { describe, expect, it } from 'vitest'
import { resolveToolModelId, toolDefaultModelId, toolModelDrifted, toolModelOption, toolModelSource } from '../src/tool-model-view.ts'

const config = {
  modelId: 'claude-opus-5-5[1M]', field: 'env.ANTHROPIC_MODEL', path: '/home/me/.claude/settings.json', updatedAt: '2026-12-05T03:50:11.308Z',
  aliases: { opus: 'claude-opus-5-5[1M]', sonnet: 'claude-sonnet-5-5[1M]', fable: 'claude-fable-5-2[1M]' },
}
const aliasConfig = { modelId: 'fable', field: 'model', path: '/home/me/.claude/settings.json', resolvedModelId: 'claude-fable-5-2[1M]', aliases: { fable: 'claude-fable-5-2[1M]' } }

describe('tool model view', () => {
  it('shows the tool current model, resolving an alias to the concrete model', () => {
    expect(toolDefaultModelId(config)).toBe('claude-opus-5-5[1M]')
    expect(toolDefaultModelId(aliasConfig)).toBe('claude-fable-5-2[1M]')
    expect(toolDefaultModelId(undefined)).toBeUndefined()
    expect(resolveToolModelId(config, 'fable')).toBe('claude-fable-5-2[1M]')
    expect(resolveToolModelId(config, 'gpt-6-astra')).toBe('gpt-6-astra')
    expect(resolveToolModelId(config, undefined)).toBeUndefined()
  })

  it('flags drift only against the concrete model, never on an alias that points at it', () => {
    expect(toolModelDrifted(config, 'opus')).toBe(false)
    expect(toolModelDrifted(config, 'claude-opus-5-5[1M]')).toBe(false)
    expect(toolModelDrifted(config, 'fable')).toBe(true)
    expect(toolModelDrifted(config, undefined)).toBe(false)
    expect(toolModelDrifted(undefined, 'fable')).toBe(false)
  })

  it('offers a switchable option only when the engine actually lists it', () => {
    expect(toolModelOption(config, ['default', 'opus', 'fable', 'sonnet', 'haiku'])).toBe('opus')
    expect(toolModelOption(config, ['claude-opus-5-5[1M]'])).toBe('claude-opus-5-5[1M]')
    expect(toolModelOption(config, ['default', 'haiku'])).toBeUndefined()
    expect(toolModelOption(aliasConfig, ['default', 'fable'])).toBe('fable')
    expect(toolModelOption(undefined, ['opus'])).toBeUndefined()
  })

  it('explains where the value comes from, including when the config was last changed', () => {
    expect(toolModelSource(config)).toBe('/home/me/.claude/settings.json · env.ANTHROPIC_MODEL · 更新于 2026-12-05 03:50')
    expect(toolModelSource({ modelId: 'gpt-6-astra', field: 'model', path: '/home/me/.codex/config.toml' })).toBe('/home/me/.codex/config.toml · model')
  })
})
