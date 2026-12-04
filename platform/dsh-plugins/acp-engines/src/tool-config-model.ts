/**
 * 工具自身配置里的「当前模型」。
 *
 * cc-switch 等切换工具把选择写进工具自己的配置文件（`~/.claude/settings.json`、
 * `~/.codex/config.toml`、`~/.gemini/.env`），而不是写进 Lumo。Lumo 之前只读引擎握手
 * 返回的模型目录，既看不到工具当前选中的模型，也会用历史固定的 modelId 覆盖它 ——
 * 这就是「工具加载的模型跟 cc-switch 切换的模型不一致」的来源。
 *
 * 这里只读、不写、不执行任何工具，也不推断登录状态：读不到就是读不到（undefined）。
 * 结果只用于解释「工具现在会用哪个模型」，不作为可切换的模型目录。
 */
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { validModelId } from './session-models.ts'

export interface ToolConfigModel {
  engineId: string
  /** 工具配置里声明的模型标识；无法解析时不存在 */
  modelId: string
  /** 该值来自配置里的哪个字段，便于界面解释来源 */
  field: string
  /** 配置文件绝对路径 */
  path: string
  /** 配置文件最后修改时间（ISO），用于判断切换工具是否又改过 */
  updatedAt?: string
}

const MAX_BYTES = 512 * 1024

const read = (path: string): { text: string; updatedAt?: string } | undefined => {
  try {
    const stat = statSync(path)
    if (!stat.isFile() || stat.size > MAX_BYTES) return undefined
    return { text: readFileSync(path, 'utf8'), updatedAt: stat.mtime.toISOString() }
  } catch { return undefined }
}

const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}

/** Claude Code：`env.ANTHROPIC_MODEL` 优先，其次顶层 `model`（可为 fable/opus 之类的别名）。 */
export const parseClaudeSettings = (text: string): { modelId: string; field: string } | undefined => {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return undefined }
  const root = object(parsed), env = object(root.env)
  for (const [field, value] of [['env.ANTHROPIC_MODEL', env.ANTHROPIC_MODEL], ['model', root.model]] as const) {
    if (validModelId(value)) return { modelId: value.trim(), field }
  }
  return undefined
}

/** Codex：只认第一个 `[section]` 之前的顶层 `model = "..."`，避免读到 provider 内部的同名键。 */
export const parseCodexConfig = (text: string): { modelId: string; field: string } | undefined => {
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim()
    if (line.startsWith('[')) return undefined
    const match = /^model\s*=\s*["']([^"']+)["']/u.exec(line)
    if (match && validModelId(match[1])) return { modelId: match[1]!.trim(), field: 'model' }
  }
  return undefined
}

/** Gemini CLI：`.env` 里的 `GEMINI_MODEL=`。 */
export const parseGeminiEnv = (text: string): { modelId: string; field: string } | undefined => {
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^GEMINI_MODEL\s*=\s*(.+)$/u.exec(line)
    const value = match?.[1]?.trim().replace(/^["']|["']$/gu, '')
    if (value && validModelId(value)) return { modelId: value, field: 'GEMINI_MODEL' }
  }
  return undefined
}

interface ConfigSource { file: string; field: string; parse: (text: string) => { modelId: string; field: string } | undefined }

/** engineId → 该工具读取自身模型配置的位置。未列出的引擎没有可只读读取的约定位置。 */
const SOURCES: Readonly<Record<string, ConfigSource>> = {
  'claude-code': { file: '.claude/settings.json', field: 'settings.json', parse: parseClaudeSettings },
  codex: { file: '.codex/config.toml', field: 'config.toml', parse: parseCodexConfig },
  'codex-acp': { file: '.codex/config.toml', field: 'config.toml', parse: parseCodexConfig },
  gemini: { file: '.gemini/.env', field: '.env', parse: parseGeminiEnv },
}

export const toolConfigModel = (engineId: string, home: string | undefined = process.env.HOME): ToolConfigModel | undefined => {
  const source = SOURCES[engineId]
  if (!source || !home) return undefined
  const path = join(home, source.file), file = read(path)
  if (!file) return undefined
  const parsed = source.parse(file.text)
  if (!parsed) return undefined
  return { engineId, modelId: parsed.modelId, field: parsed.field, path, ...(file.updatedAt ? { updatedAt: file.updatedAt } : {}) }
}
