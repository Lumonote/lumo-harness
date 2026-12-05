import { describe, expect, it } from 'vitest'
import { summarizeToolTitle, toolActionLabel, toolTarget } from '../src/client/tool-title.ts'

describe('tool title summarisation', () => {
  it('unwraps a shell wrapper so the conversation shows the command, not the whole invocation', () => {
    const title = "执行: /bin/zsh -lc 'rg --files -g AGENTS.md -g package.json -g README* -g Cargo.toml -g pyproject.toml -g go.mod -g Make'"
    expect(toolActionLabel(undefined, title)).toBe('运行')
    const target = toolTarget(title)
    expect(target.startsWith('rg --files')).toBe(true)
    expect(target).not.toContain('/bin/zsh')
    expect(target).not.toContain('-lc')
    expect(target.length).toBeLessThanOrEqual(78)
  })

  it('drops a leading cd so the real command stays visible', () => {
    expect(toolTarget('执行: /bin/bash -lc "cd /work/lumo-harness && git status --short --branch"')).toBe('git status --short --branch')
  })

  it('keeps the engine action kind ahead of the title verb', () => {
    expect(toolActionLabel('read', '执行: /bin/zsh -lc cat README.md')).toBe('读取')
    expect(toolActionLabel('execute', '读取 README.md')).toBe('运行')
    expect(toolActionLabel(undefined, '整理会议纪要')).toBe('工具')
  })

  it('does not repeat the action word already present in the target', () => {
    expect(summarizeToolTitle('运行 pnpm test')).toEqual({ action: '运行', target: 'pnpm test' })
    expect(summarizeToolTitle('Read src/a.ts')).toEqual({ action: '读取', target: 'src/a.ts' })
  })

  it('truncates by whole words and never invents content', () => {
    const long = `执行: /bin/zsh -lc 'rg --files ${Array.from({ length: 30 }, (_, i) => `-g file${i}.ts`).join(' ')}'`
    const target = toolTarget(long)
    expect(target.endsWith('…')).toBe(true)
    expect(target).not.toMatch(/\S…$/u)
    for (const word of target.replace(/ …$/u, '').split(' ')) expect(long).toContain(word)
  })

  it('falls back to the original title when there is nothing to unwrap', () => {
    expect(toolTarget('codegraph.codegraph_explore')).toBe('codegraph.codegraph_explore')
    expect(toolTarget('工具: codegraph.codegraph_explore')).toBe('codegraph.codegraph_explore')
    expect(toolTarget('')).toBe('工具调用')
  })
})
