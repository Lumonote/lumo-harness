import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import { findExecutable, type EngineRegistry } from './registry.ts'

// Desktop-only tools, ACP-only servers and dynamically discovered agents are not terminal commands.
const interactive = new Map<string, string>([
  ['claude-code', 'claude'], ['codex', 'codex'], ['gemini', 'gemini'],
  ['codebuddy', 'codebuddy'], ['trae', 'traecli'], ['kiro', 'kiro-cli'],
  ['github-copilot', 'copilot'], ['opencode', 'opencode'], ['qwen-code', 'qwen'],
  ['qoder', 'qoder'], ['grok-build', 'grok'], ['antigravity', 'agy'],
  ['minimax-code', 'mcode'], ['kimi-code', 'kimi'], ['kilo', 'kilo'], ['muse', 'muse'],
  ['openclaw', 'openclaw'], ['pi', 'pi'], ['oh-my-pi', 'omp'], ['hermes', 'hermes'],
])

const absolute = (value: string) => isAbsolute(value) && !/[\x00-\x1f]/u.test(value)
const command = (path: string) => basename(path).replace(/\.exe$/iu, '')

/** Resolve a local interactive launch only. Never forward ACP arguments, a prompt or the host environment. */
export function resolveInteractiveCli(engineId: string, registry: EngineRegistry): { bin: string; args: string[]; env: Record<string, string> } | undefined {
  if (engineId === 'codex-acp') {
    if ('error' in registry.resolve(engineId)) return
    return resolveInteractiveCli('codex', registry)
  }
  const name = interactive.get(engineId)
  if (!name) return
  const engine = registry.resolve(engineId)
  if ('error' in engine || !absolute(engine.bin)) return
  const dir = dirname(engine.bin)
  let bin = engine.bin
  if (engineId === 'claude-code' || engineId === 'pi') {
    // The managed release installs the interactive program beside the adapter. A
    // system install can supply it separately, in the location found by the registry.
    const sibling = join(dir, name)
    const env = engine.definition.env
    const piDir = env?.PATH?.split(delimiter)[0]
    const configured = engineId === 'claude-code'
      ? env?.CLAUDE_CODE_EXECUTABLE ?? process.env.CLAUDE_CODE_EXECUTABLE
      : piDir && join(piDir, 'pi')
    const companion = findExecutable(sibling)
      ?? (configured && absolute(configured) && command(configured) === name ? findExecutable(configured) : undefined)
    if (!companion) return
    bin = companion
  }
  if (command(bin) !== name && !(engineId === 'qoder' && command(bin) === 'qodercli')) return
  const args = engineId === 'openclaw' ? ['tui'] : engineId === 'kiro' ? ['chat'] : []
  // Keep companion runtimes (notably Bun) discoverable without inheriting relative PATH entries.
  // The user's shell already has its PATH. Avoid sending the host's unrelated
  // private search paths to the browser or overflowing the PTY input buffer.
  const dirs = [dirname(bin), dir, dirname(process.execPath)]
  if (process.platform !== 'win32') dirs.push('/usr/bin', '/bin', '/usr/sbin', '/sbin')
  return { bin, args, env: { PATH: [...new Set(dirs.filter(absolute))].join(delimiter) } }
}
