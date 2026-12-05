import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseClaudeSettings, parseCodexConfig, parseGeminiEnv, toolConfigEnv, toolConfigModel } from '../src/tool-config-model.ts'

const homes: string[] = []
const home = () => { const dir = mkdtempSync(join(tmpdir(), 'lumo-tool-model-')); homes.push(dir); return dir }
afterEach(() => { homes.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })) })

describe('tool config model is read, never written', () => {
  it('prefers the Claude env model over the top-level alias', () => {
    expect(parseClaudeSettings(JSON.stringify({ model: 'fable', env: { ANTHROPIC_MODEL: 'claude-opus-5-5[1M]' } }))).toEqual({ modelId: 'claude-opus-5-5[1M]', field: 'env.ANTHROPIC_MODEL' })
    expect(parseClaudeSettings(JSON.stringify({ model: 'fable' }))).toEqual({ modelId: 'fable', field: 'model' })
    expect(parseClaudeSettings('not json')).toBeUndefined()
    expect(parseClaudeSettings(JSON.stringify({ env: { ANTHROPIC_MODEL: 42 } }))).toBeUndefined()
  })

  it('reads only the top-level Codex model, never a provider section key', () => {
    expect(parseCodexConfig('model_provider = "custom"\nmodel = "gpt-6-astra"\n\n[model_providers.custom]\nmodel = "wrong"\n')).toEqual({ modelId: 'gpt-6-astra', field: 'model' })
    expect(parseCodexConfig('[profiles.other]\nmodel = "wrong"\n')).toBeUndefined()
    expect(parseCodexConfig('model = 12\n')).toBeUndefined()
  })

  it('reads GEMINI_MODEL from the CLI env file and ignores comments', () => {
    expect(parseGeminiEnv('# note\nGEMINI_API_KEY=sk-x\nGEMINI_MODEL="gemini-3.1-pro-high"\n')).toEqual({ modelId: 'gemini-3.1-pro-high', field: 'GEMINI_MODEL' })
    expect(parseGeminiEnv('GEMINI_API_KEY=sk-x\n')).toBeUndefined()
  })

  it('resolves Claude aliases to the concrete models the tool configures', () => {
    expect(parseClaudeSettings(JSON.stringify({ model: 'fable', env: { ANTHROPIC_MODEL: 'claude-opus-5-5[1M]', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5[1M]', ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5-2[1M]' } })))
      .toEqual({ modelId: 'claude-opus-5-5[1M]', field: 'env.ANTHROPIC_MODEL', aliases: { opus: 'claude-opus-5-5[1M]', fable: 'claude-fable-5-2[1M]' } })
    expect(parseClaudeSettings(JSON.stringify({ model: 'fable', env: { ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5-2[1M]' } })))
      .toEqual({ modelId: 'fable', field: 'model', aliases: { fable: 'claude-fable-5-2[1M]' }, resolvedModelId: 'claude-fable-5-2[1M]' })
  })

  it('hands the engine only the model selection keys from the tool config', () => {
    const dir = home()
    mkdirSync(join(dir, '.claude'))
    writeFileSync(join(dir, '.claude/settings.json'), JSON.stringify({ env: {
      ANTHROPIC_MODEL: 'claude-opus-5-5[1M]', ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5-2[1M]',
      ANTHROPIC_AUTH_TOKEN: 'secret', ANTHROPIC_BASE_URL: 'https://gateway.example', CLAUDE_CODE_SUBAGENT_MODEL: 'opus[1m]',
    } }))
    expect(toolConfigEnv('claude-code', dir)).toEqual({ ANTHROPIC_MODEL: 'claude-opus-5-5[1M]', ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5-2[1M]', CLAUDE_CODE_SUBAGENT_MODEL: 'opus[1m]' })
    expect(toolConfigEnv('codex', dir)).toEqual({})
    expect(toolConfigEnv('claude-code', home())).toEqual({})
  })

  it('resolves each engine against its own config file and stays undefined when absent', () => {
    const dir = home()
    mkdirSync(join(dir, '.claude')); writeFileSync(join(dir, '.claude/settings.json'), JSON.stringify({ env: { ANTHROPIC_MODEL: 'claude-opus-5-5[1M]' } }))
    mkdirSync(join(dir, '.codex')); writeFileSync(join(dir, '.codex/config.toml'), 'model = "gpt-6-astra"\n')
    expect(toolConfigModel('claude-code', dir)).toMatchObject({ modelId: 'claude-opus-5-5[1M]', field: 'env.ANTHROPIC_MODEL', path: join(dir, '.claude/settings.json') })
    expect(toolConfigModel('codex', dir)?.modelId).toBe('gpt-6-astra')
    expect(toolConfigModel('codex-acp', dir)?.modelId).toBe('gpt-6-astra')
    expect(toolConfigModel('gemini', dir)).toBeUndefined()
    expect(toolConfigModel('qwen-code', dir)).toBeUndefined()
    expect(toolConfigModel('claude-code', home())).toBeUndefined()
  })
})
