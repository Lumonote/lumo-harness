/**
 * 工具当前模型的展示与比对（纯函数，浏览器与宿主共用；不读文件、不猜登录状态）。
 *
 * 约定：界面默认展示**工具自己的当前模型**。会话、角色或 Agent 档案里固定了别的模型时，
 * 才把它标成偏离，并尽量给出一个能切回工具当前模型的可选项。
 */
export interface ToolConfigModelLike {
  modelId: string
  field: string
  path: string
  updatedAt?: string
  resolvedModelId?: string
  aliases?: Record<string, string>
}

/** 工具当前模型的具体 id：配置写的是别名时取别名指向的具体模型。 */
export const toolDefaultModelId = (config: ToolConfigModelLike | undefined): string | undefined => {
  if (!config) return undefined
  return config.resolvedModelId ?? config.modelId
}

/** 把引擎握手/会话返回的模型 id 翻译成具体模型；认不出就原样返回。 */
export const resolveToolModelId = (config: ToolConfigModelLike | undefined, id: string | undefined): string | undefined => {
  if (!id) return undefined
  return config?.aliases?.[id] ?? id
}

/** 会话/固定模型是否偏离工具当前模型；两边都解析成具体模型后再比。 */
export const toolModelDrifted = (config: ToolConfigModelLike | undefined, id: string | undefined): boolean => {
  const tool = toolDefaultModelId(config)
  if (!tool || !id) return false
  return resolveToolModelId(config, id) !== tool
}

/**
 * 能把会话切回工具当前模型的可选项：必须是引擎当前提供的列表里的值。
 * 工具配的是具体模型而引擎只给别名时，反查别名；反查不到就返回 undefined（只能重连）。
 */
export const toolModelOption = (config: ToolConfigModelLike | undefined, availableIds: readonly string[]): string | undefined => {
  const tool = toolDefaultModelId(config)
  if (!tool) return undefined
  if (availableIds.includes(tool)) return tool
  const alias = Object.entries(config?.aliases ?? {}).find(([, concrete]) => concrete === tool)?.[0]
  return alias && availableIds.includes(alias) ? alias : undefined
}

/** 来源说明：文件 · 字段 · 更新时间，让「这是工具自己选的」可核对。 */
export const toolModelSource = (config: ToolConfigModelLike): string => {
  const updated = config.updatedAt ? ` · 更新于 ${config.updatedAt.slice(0, 16).replace('T', ' ')}` : ''
  return `${config.path} · ${config.field}${updated}`
}
