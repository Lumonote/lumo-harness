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
 *
 * 另外导出 `toolConfigEnv`：把工具配置里「选模型」相关的键交给引擎子进程。
 * 实测 Claude Code 的 ACP 适配器**不读** settings.json 里的 `env` 块（cc-switch 正是写在
 * 那里），只认进程环境变量与顶层 `model` 键；不注入的话会话会跑在 `model` 键的旧别名上，
 * 与 cc-switch 当前选择不一致。WorkBuddy 则需要桌面端生成的产品快照路径来加载同一份模型目录。
 */
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { workBuddyModel, workBuddyProductEnv } from './workbuddy-model.ts'
import { validModelId } from './session-models.ts'

export interface ToolConfigModel {
  engineId: string
  /** 工具配置里声明的模型标识；可能是别名（fable / opus …） */
  modelId: string
  /** 该值来自配置里的哪个字段，便于界面解释来源 */
  field: string
  /** 配置文件绝对路径 */
  path: string
  /** 配置文件最后修改时间（ISO），用于判断切换工具是否又改过 */
  updatedAt?: string
  /** modelId 是别名时，工具配置里该别名指向的具体模型 */
  resolvedModelId?: string
  /** 别名 → 具体模型；用于把引擎握手返回的别名翻译成真实模型 */
  aliases?: Record<string, string>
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

/** Claude Code 的别名 → 承载该别名具体模型的 env 键。 */
const CLAUDE_ALIAS_ENV: Readonly<Record<string, string>> = {
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
}

/** 决定「用哪个模型」的 env 键：注入子进程后，适配器才会与工具配置一致。 */
export const CLAUDE_MODEL_ENV_KEYS: readonly string[] = [
  'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_MODEL',
  ...Object.values(CLAUDE_ALIAS_ENV),
  'ANTHROPIC_REASONING_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL',
]

export interface ParsedToolModel { modelId: string; field: string; resolvedModelId?: string; aliases?: Record<string, string> }

const claudeAliases = (env: Record<string, unknown>): Record<string, string> | undefined => {
  const aliases: Record<string, string> = {}
  for (const [alias, key] of Object.entries(CLAUDE_ALIAS_ENV)) if (validModelId(env[key])) aliases[alias] = (env[key] as string).trim()
  return Object.keys(aliases).length ? aliases : undefined
}

/**
 * Claude Code：`env.ANTHROPIC_MODEL` 优先，其次顶层 `model`（可为 fable/opus 之类的别名）。
 * 优先级依据官方文档：命令行 > ANTHROPIC_MODEL 环境变量 > 设置文件 model 键。
 */
export const parseClaudeSettings = (text: string): ParsedToolModel | undefined => {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return undefined }
  const root = object(parsed), env = object(root.env)
  const aliases = claudeAliases(env)
  for (const [field, value] of [['env.ANTHROPIC_MODEL', env.ANTHROPIC_MODEL], ['model', root.model]] as const) {
    if (!validModelId(value)) continue
    const modelId = value.trim()
    const resolvedModelId = aliases?.[modelId]
    return { modelId, field, ...(aliases ? { aliases } : {}), ...(resolvedModelId ? { resolvedModelId } : {}) }
  }
  return undefined
}

/** Codex：只认第一个 `[section]` 之前的顶层 `model = "..."`，避免读到 provider 内部的同名键。 */
export const parseCodexConfig = (text: string): ParsedToolModel | undefined => {
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim()
    if (line.startsWith('[')) return undefined
    const match = /^model\s*=\s*["']([^"']+)["']/u.exec(line)
    if (match && validModelId(match[1])) return { modelId: match[1]!.trim(), field: 'model' }
  }
  return undefined
}

/** Gemini CLI：`.env` 里的 `GEMINI_MODEL=`。 */
export const parseGeminiEnv = (text: string): ParsedToolModel | undefined => {
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^GEMINI_MODEL\s*=\s*(.+)$/u.exec(line)
    const value = match?.[1]?.trim().replace(/^["']|["']$/gu, '')
    if (value && validModelId(value)) return { modelId: value, field: 'GEMINI_MODEL' }
  }
  return undefined
}

interface ConfigSource { file: string; field: string; parse: (text: string) => ParsedToolModel | undefined }

/** engineId → 该工具读取自身模型配置的位置。未列出的引擎没有可只读读取的约定位置。 */
const SOURCES: Readonly<Record<string, ConfigSource>> = {
  'claude-code': { file: '.claude/settings.json', field: 'settings.json', parse: parseClaudeSettings },
  codex: { file: '.codex/config.toml', field: 'config.toml', parse: parseCodexConfig },
  'codex-acp': { file: '.codex/config.toml', field: 'config.toml', parse: parseCodexConfig },
  gemini: { file: '.gemini/.env', field: '.env', parse: parseGeminiEnv },
}

export const toolConfigModel = (engineId: string, home: string | undefined = process.env.HOME): ToolConfigModel | undefined => {
  if (home && engineId === 'workbuddy') return workBuddyModel(home)
  const source = SOURCES[engineId]
  if (!source || !home) return undefined
  const path = join(home, source.file), file = read(path)
  if (!file) return undefined
  const parsed = source.parse(file.text)
  if (!parsed) return undefined
  return { engineId, modelId: parsed.modelId, field: parsed.field, path, ...(file.updatedAt ? { updatedAt: file.updatedAt } : {}), ...(parsed.resolvedModelId ? { resolvedModelId: parsed.resolvedModelId } : {}), ...(parsed.aliases ? { aliases: parsed.aliases } : {}) }
}

/**
 * 交给引擎子进程的「选模型」环境变量，取自工具自己的配置。
 *
 * WorkBuddy 由 CLI 自行读取产品快照，Claude Code 只注入模型选择键。
 * Codex 读自己的 config.toml、Gemini CLI 读自己的 `.env`。
 */
export const toolConfigEnv = (engineId: string, home: string | undefined = process.env.HOME): Record<string, string> => {
  if (home && engineId === 'workbuddy') return workBuddyProductEnv(home)
  if (engineId !== 'claude-code' || !home) return {}
  const file = read(join(home, '.claude/settings.json'))
  if (!file) return {}
  let parsed: unknown
  try { parsed = JSON.parse(file.text) } catch { return {} }
  const env = object(object(parsed).env)
  const result: Record<string, string> = {}
  for (const key of CLAUDE_MODEL_ENV_KEYS) if (validModelId(env[key])) result[key] = (env[key] as string).trim()
  return result
}
