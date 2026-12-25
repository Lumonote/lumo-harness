/**
 * 工具标题提炼。
 *
 * 引擎给的工具标题常常是整条 shell 命令（`执行: /bin/zsh -lc 'rg --files -g AGENTS.md …'`），
 * 直接铺在对话里既难读又占满整屏。这里只做「把原文压成一行」的事实性改写：
 * 认出前缀动作、剥掉 shell 包装与 cd 前缀、按词截断。原文不做任何推测，
 * 始终保留在 title 属性与展开详情里，需要看细节时仍然看得到。
 */

const kindLabels: Record<string, string> = {
  read: '读取', edit: '编辑', delete: '删除', move: '移动', search: '搜索',
  execute: '运行', think: '思考', fetch: '获取', switch_mode: '切换模式', other: '工具',
}

const prefixLabels: Record<string, string> = {
  执行: '运行', 运行: '运行', 命令: '运行', 工具: '工具', 调用: '工具',
  读取: '读取', 查看: '读取', 编辑: '编辑', 修改: '编辑', 更新: '编辑', 写入: '编辑', 补丁: '编辑',
  搜索: '搜索', 查找: '搜索', 删除: '删除', 移动: '移动', 获取: '获取', 思考: '思考',
}

const prefixNames = Object.keys(prefixLabels).join('|')
/** `执行: …` / `工具：…` 这类引擎自带的中文前缀。 */
const prefixed = new RegExp(`^(${prefixNames})\\s*[:：]\\s*([\\s\\S]+)$`, 'u')

/** 没有前缀时按标题里的真实动词归类；认不出就写「工具」，不猜。 */
const verbPatterns: Array<[RegExp, string]> = [
  [/读取|查看|\bread\b|\bview\b|\bopen\b/iu, '读取'],
  [/编辑|修改|更新|写入|补丁|\bedit\b|\bwrite\b|\bpatch\b|\breplace\b|\bupdate\b/iu, '编辑'],
  [/运行|执行|命令|\brun\b|\bexec\b|bash|shell|\btest\b/iu, '运行'],
  [/搜索|查找|\bsearch\b|grep|glob|\bfind\b/iu, '搜索'],
]

/** 目标里已经带着动作词时去掉，避免「运行 运行 pnpm test」这种重复。 */
const leadingVerb = /^(?:读取|查看|编辑|修改|更新|写入|补丁|运行|执行|命令|搜索|查找|删除|移动|获取|思考|read|view|open|edit|write|patch|replace|update|run|exec|search|grep|glob|find)\s+/iu

const shellName = /^(?:\S*[/\\])?(?:sh|bash|zsh|fish|dash|ksh|cmd)(?:\.exe)?$/iu
const shellFlag = /^-[a-z]*c\b/iu

/** 动作文案：优先用引擎给的动作类型，其次前缀，最后标题里的动词。 */
export const toolActionLabel = (kind: string | undefined, title: string): string => {
  const normalized = kind?.toLowerCase()
  if (normalized && kindLabels[normalized]) return kindLabels[normalized]!
  const match = prefixed.exec(title ?? '')
  if (match) return prefixLabels[match[1]!] ?? '工具'
  for (const [pattern, label] of verbPatterns) if (pattern.test(title ?? '')) return label
  return '工具'
}

const unquote = (text: string): string => {
  const quote = text[0]
  return (quote === '"' || quote === "'") && text.length > 1 && text.endsWith(quote) ? text.slice(1, -1) : text
}

/** 剥掉 `/bin/zsh -lc '…'` 包装和 `cd <目录> &&` 前缀，只留下真正执行的命令。 */
const unwrapShell = (text: string): string => {
  const trimmed = text.trim()
  const tokens = trimmed.split(/\s+/u)
  if (tokens.length < 3 || !shellName.test(tokens[0]!) || !shellFlag.test(tokens[1]!)) return trimmed
  const body = unquote(tokens.slice(2).join(' '))
  return body.replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/u, '').trim() || trimmed
}

const TARGET_LIMIT = 76

/** 按词截断，不切断单词；被截掉的部分在 title 属性与展开详情里仍然完整。 */
const shorten = (text: string): string => {
  const flat = text.replace(/\s+/gu, ' ').trim()
  if (flat.length <= TARGET_LIMIT) return flat
  let kept = ''
  for (const token of flat.split(' ')) {
    if (kept && kept.length + 1 + token.length > TARGET_LIMIT) break
    kept = kept ? `${kept} ${token}` : token
  }
  return `${kept || flat.slice(0, TARGET_LIMIT)} …`
}

/** 一行可读目标：前缀之后的正文，剥掉 shell 包装后按词截断。 */
export const toolTarget = (title: string): string => {
  const raw = (title ?? '').trim() || '工具调用'
  const match = prefixed.exec(raw)
  let body = match ? match[2]!.trim() : raw
  body = unwrapShell(body)
  if (!match) {
    const stripped = body.replace(leadingVerb, '').trim()
    if (stripped) body = stripped
  }
  return shorten(body) || raw
}

export interface ToolSummary { action: string; target: string }

/** 动作 + 一行目标；原文由调用方保留在 title 属性里。 */
export const summarizeToolTitle = (title: string, kind?: string): ToolSummary => ({
  action: toolActionLabel(kind, title ?? ''),
  target: toolTarget(title ?? ''),
})
