export const toolState = (status: string): 'completed' | 'failed' | 'cancelled' | 'running' | 'pending' | 'unknown' =>
  status === 'in_progress' || status === 'running' ? 'running' : status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'pending' ? status : 'unknown'
const labels = { completed: '已完成', failed: '失败', cancelled: '已停止', running: '执行中', pending: '等待中', unknown: '状态待确认' }
export const toolStateLabel = (status: string) => labels[toolState(status)]
export const toolStateCounts = (items: readonly { status: string }[]) => {
  const counts = { completed: 0, failed: 0, cancelled: 0, running: 0, pending: 0, unknown: 0 }
  for (const item of items) counts[toolState(item.status)]++
  return counts
}
export const roomActivityId = (turn: string, role: string, tool?: string) => JSON.stringify([turn, role, ...(tool ? [tool] : [])])
