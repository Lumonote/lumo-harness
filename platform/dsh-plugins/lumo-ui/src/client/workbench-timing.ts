/** Page-local timings only. Never retain titles, identifiers, URLs or errors. */
export const timingLabels = {
  entry: '页面导航至工作台模块初始化',
  runtime: '目录首次观察到运行时就绪',
  controls: '首个可用的会话目录控件',
  initialRead: '首次授权目录请求',
  directory: '首次目录数据挂载',
  import: '按需模块加载',
  mount: '按需模块加载后挂载',
  activity: '执行记录列表挂载',
  search: '输入关键词至执行记录更新',
  summary: '本机摘要准备',
  wordReady: '打开 Word 至就绪',
  sheetReady: '打开 Excel 至就绪',
  textReady: '打开文本至就绪',
}
type Stage = keyof typeof timingLabels
const history = new Map<Stage, number[]>()
// Desktop preview and staged module loaders need not provide a performance clock.
export const timingNow = () => globalThis.performance?.now?.() ?? Number.NaN
const origin = timingNow()
if (typeof window !== 'undefined' && window.performance?.getEntriesByType?.('navigation').length) {
  recordTiming('entry', 0, true)
}
export function recordTiming(stage: Stage, start = origin, once = false) {
  if (once && history.has(stage)) return
  const value = timingNow() - start
  if (!Number.isFinite(value) || value < 0) return
  const samples = history.get(stage) ?? []
  if (samples.length >= 100) samples.shift()
  samples.push(value)
  history.set(stage, samples)
}
export function workbenchTimings() {
  return [...history].map(([stage, values]) => {
    const sorted = values.slice().sort((a, b) => a - b)
    const at = (q: number) => Math.round(sorted[Math.ceil(q * sorted.length) - 1]!)
    return { stage, label: timingLabels[stage], count: values.length, last: Math.round(values.at(-1)!),
      ...(values.length >= 20 ? { p50: at(.5), p95: at(.95) } : {}) }
  })
}
