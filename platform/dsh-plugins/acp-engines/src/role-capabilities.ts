/** Shared by role configuration, task routing and the browser; names never grant tool permissions. */
export const PROJECT_CAPABILITIES = ['planning', 'frontend', 'backend', 'testing', 'review', 'documentation', 'general'] as const
export type ProjectCapability = string
export const CAPABILITY_LIMITS = { count: 16, name: 32 } as const
const labels = new Map<string, string>([
  ['planning', '规划'], ['frontend', '前端'], ['backend', '后端'], ['testing', '测试'], ['review', '评审'], ['documentation', '文档'], ['general', '通用开发'],
])
const aliases = new Map([...labels].flatMap(([id, label]) => [[id, id], [label, id]] as Array<[string, string]>))
export const capabilityLabel = (value: ProjectCapability): string => labels.get(value) ?? value

export function capabilityName(value: unknown): ProjectCapability {
  if (typeof value !== 'string') throw new Error('能力名称需要文字')
  const name = value.trim().normalize('NFC')
  if (name.length > CAPABILITY_LIMITS.name || !/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+#/-]*$/u.test(name)) throw new Error('能力名称需为 1–32 个字符，可用中英文、数字、空格及 . _ + # / -')
  return aliases.get(name.toLowerCase()) ?? name
}

export function capabilityList(value: unknown): ProjectCapability[] {
  if (!Array.isArray(value) || value.length > CAPABILITY_LIMITS.count) throw new Error('项目能力标签无效，最多选择 16 项')
  const names = value.map(capabilityName)
  if (new Set(names).size !== names.length) throw new Error('项目能力标签重复')
  return names
}

export const capabilityOptions = (...groups: ReadonlyArray<readonly ProjectCapability[]>): ProjectCapability[] => [...new Set([...PROJECT_CAPABILITIES, ...groups.flat()])]
