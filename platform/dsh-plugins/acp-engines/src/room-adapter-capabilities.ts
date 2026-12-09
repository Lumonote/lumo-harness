import { ADAPTER_CAPABILITIES, type AdapterCapability, type AdapterManifest } from '../../../shared/seam-contracts/adapter-manifest.ts'

export interface RoomAdapterCandidate {
  id: string
  available: boolean
  adapterCapabilities?: AdapterManifest['capabilities']
}
export const adapterCapabilityLabels: Record<AdapterCapability, string> = {
  codeEdit: '编辑工作区文件', webSearch: '网页搜索', computerUse: '操作电脑', mcp: 'MCP 工具',
  loadSession: '恢复会话', image: '读取图片', embeddedContext: '嵌入上下文',
}
export function requiredAdapterCapabilities(value: unknown): AdapterCapability[] {
  if (!Array.isArray(value) || value.length > ADAPTER_CAPABILITIES.length || value.some(key => !ADAPTER_CAPABILITIES.includes(key as AdapterCapability))) throw new TypeError('角色所需引擎能力无效')
  return [...new Set(value)] as AdapterCapability[]
}
export function missingAdapterCapabilities(required: readonly AdapterCapability[] = [], capabilities?: AdapterManifest['capabilities']): AdapterCapability[] {
  return required.filter(key => capabilities?.[key] !== true)
}
/** Only explicit adapter facts participate; skill names and role prose do not grant capabilities. */
export function selectRoomAdapter(engines: readonly RoomAdapterCandidate[], required: readonly AdapterCapability[] = [], preferred: readonly AdapterCapability[] = [], offset = 0): string {
  const eligible = engines.filter(engine => engine.available && !missingAdapterCapabilities(required, engine.adapterCapabilities).length)
  if (!eligible.length) return ''
  const scores = eligible.map(engine => preferred.filter(key => engine.adapterCapabilities?.[key] === true).length)
  const best = eligible.filter((_engine, index) => scores[index] === Math.max(...scores))
  return best[offset % best.length]!.id
}
