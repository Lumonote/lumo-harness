import { api, ApiError } from './api.ts'

export interface HandoffMessage { role: 'user' | 'assistant'; text: string }
export interface HandoffDevice { node_id: string; owner_user_id: string; os: string; arch: string; online: boolean }
export interface HandoffItem {
  id: string; source_id: string; target_id: string; source_owner: string; target_owner: string
  kind: 'conversation' | 'task'; title: string
  status: 'pending' | 'accepted' | 'rejected' | 'cancelled' | 'completed' | 'failed'
  created_at: string; updated_at: string
  text?: string; messages?: HandoffMessage[]; result?: string
}
export interface HandoffRequest {
  action: 'nodes' | 'list' | 'get' | 'send' | 'accept' | 'reject' | 'cancel' | 'complete' | 'fail'
  id?: string; request_id?: string; target_id?: string; kind?: HandoffItem['kind']
  title?: string; text?: string; messages?: HandoffMessage[]; result?: string
}
export interface HandoffResponse {
  self?: HandoffDevice; devices?: HandoffDevice[]
  inbox?: HandoffItem[]; outbox?: HandoffItem[]; item?: HandoffItem
}

const errors: Record<number, string> = {
  400: '请检查任务内容、长度和所选电脑。', 401: '请重新登录集群或激活本机。',
  403: '未授权或已取消，请检查设备权限和本机确认。', 404: '电脑或任务已不可用，请刷新。',
  409: '任务状态或当前设备已变化，请刷新后核对。', 413: '内容过长，请精简后再发送。',
  429: '请求过多，请稍后再试。', 501: '请在集群工作台或已接入集群的桌面端使用。',
  502: '无法连接设备通道，请检查本机服务。', 503: '设备通道未就绪，请检查集群连接。',
}

export async function handoffRequest(mode: 'local' | 'cluster', nodeId: string, request: HandoffRequest, signal?: AbortSignal): Promise<HandoffResponse> {
  const local = mode === 'local'
  if ((!nodeId && !(local ? request.action === 'list' : request.action === 'nodes')) || (local && request.action === 'nodes')) {
    throw new Error('请先选择当前电脑。')
  }
  const scope = !nodeId ? {} : local ? { expected_node_id: nodeId } : { node_id: nodeId }
  const path = local ? '/lumo/api/environment/device/handoffs' : '/lumo/api/desktop-handoffs'
  const data = await api<HandoffResponse>(path, {
    method: 'POST', body: JSON.stringify({ ...request, ...scope }), cache: 'no-store',
    ...(signal ? { signal } : {}),
  }).catch((error: unknown) => {
    if (signal?.aborted) throw error
    if (error instanceof ApiError) {
      const code = (error.body as { error?: string } | null)?.error
      if (code === 'handoff_unregistered') throw new Error('请先在桌面端的环境设置中接入集群并激活本机。')
      if (code === 'handoff_paused') throw new Error('本机已暂停接单，请恢复后再接收。')
      if (code === 'handoff_declined') throw new Error('已取消发送。')
      if (code === 'handoff_consent_unavailable') throw new Error('当前设备无法打开系统确认框，未发送。')
      if (errors[error.status]) throw new Error(errors[error.status])
    }
    throw new Error('请求未完成，请刷新核对状态。')
  })
  if (!data || typeof data !== 'object' || [data.devices, data.inbox, data.outbox].some(v => v != null && !Array.isArray(v))) throw new Error('设备响应格式错误。')
  if (request.action === 'list' && (!data.self?.node_id || (nodeId && data.self.node_id !== nodeId))) throw new Error(errors[409])
  if (request.action !== 'list' && request.action !== 'nodes') {
    const item = data.item
    if (!item || (request.id && request.id !== item.id) || (item.source_id !== nodeId && item.target_id !== nodeId)
      || (request.action === 'send' && (item.source_id !== nodeId || item.target_id !== request.target_id))) throw new Error(errors[409])
  }
  return data
}
