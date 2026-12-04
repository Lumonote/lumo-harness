/** 群组对话共用的状态文案与时间格式，避免多处各写一份。 */
export const roomStateLabels: Record<string, string> = {
  pending: '等待发言', running: '执行中', completed: '已完成', failed: '失败', cancelled: '已停止', skipped: '未执行', interrupted: '结果需核对',
  new: '尚未启动', idle: '可对话', detached: '待恢复', missing: '会话不可用', starting: '连接中',
}
export const roomStateLabel = (state: string | undefined) => (state ? roomStateLabels[state] ?? '未知' : '未知')

/** 消息头上的时钟时间，例如 15:41；无法解析时返回空串。 */
export const clockTime = (iso: string | undefined): string => {
  const epoch = Date.parse(iso ?? '')
  if (!Number.isFinite(epoch)) return ''
  return new Date(epoch).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

/** 真实耗时文案：不到一分钟给一位小数秒，更长用「分 秒」。 */
export const formatDuration = (from: string | undefined, to: string | undefined): string => {
  const start = Date.parse(from ?? ''), end = Date.parse(to ?? '')
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return ''
  const ms = end - start
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1000)} 秒`
}

/** 摘要取第一行有效正文（跳过标题行），去掉 Markdown 记号后截断。 */
export const excerpt = (text: string, max = 90): string => {
  const lines = text.split('\n').map(item => ({ heading: /^#{1,6}\s/u.test(item.trim()), clean: item.replace(/^[\s>*#-]+/u, '').replace(/[`*_]/gu, '').trim() }))
  const line = (lines.find(item => !item.heading && item.clean.length > 0) ?? lines.find(item => item.clean.length > 0))?.clean ?? ''
  return line.length > max ? `${line.slice(0, max)}…` : line
}
