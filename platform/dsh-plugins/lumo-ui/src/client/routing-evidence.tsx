import { useState } from 'react'
import type { RoomView } from '../../../acp-engines/src/role-room-model.ts'
import { history, isAmount, validRate, type Rate, type Route } from './smart-routing.ts'

export const dollars = (n: number) => n > 0 && n < .000001 ? '< $0.000001' : '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })
const percent = (n: number) => n > 0 && n < .01 ? '< 0.01%' : Number(n.toFixed(2)) + '%'
const seconds = (ms: number) => (ms / 1000).toFixed(1) + ' 秒'

export function RoomMetrics({ room }: { room: RoomView }) {
  const steps = room.turns.flatMap(t => t.steps)
  if (!steps.length) return null
  return <details className="lumo-routing-history">
    <summary>成员执行与费用 · 最近 {room.turns.length} 轮</summary>
    <ul>{room.roles.map(role => {
      const samples = steps.filter(s => s.roleId === role.id)
      const stats = history(samples)
      const tokens = samples.filter(s => s.state === 'completed' || s.state === 'failed')
        .map(s => s.totalTokens).filter(isAmount)
      return <li key={role.id}>
        <b>{role.name}</b>
        <span>{stats.attempts ? '完成 ' + stats.successes + '/' + stats.attempts : '暂无结果'}
          {stats.meanMs !== undefined && ' · 平均 ' + seconds(stats.meanMs)}</span>
        <span>{stats.priced ? dollars(stats.cost) + '（' + stats.priced + '/' + stats.attempts + ' 步）' : '费用未知'}
          {tokens.length ? ' · ' + tokens.reduce((a,b) => a+b, 0).toLocaleString() + ' tokens（' + tokens.length + ' 步）' : ''}</span>
      </li>
    })}</ul>
    <small>仅统计已加载的完成与失败步骤，含汇总。用量来自工具单步回执，未上报的步骤不计入。耗时仅统计完成且有起止时间的步骤。</small>
  </details>
}

export function Evidence({ route }: { route: Route }) {
  const { quota, stats, signals, estimate, blocked } = route
  const reset = quota?.reset ? ' · ' + new Date(quota.reset).toLocaleString() + ' 重置' : ''
  return <>
    {blocked ? <span className="lumo-route-note">{blocked}{reset}</span> : <>
      {signals.length > 0 && <span>{signals.join(' · ')}</span>}
      <span className={quota && quota.remaining <= 10 ? 'lumo-route-note' : ''}>
        {!quota ? '额度未知' : (quota.account ? '账号剩余 ' : '部分模型组剩余 ') + percent(quota.remaining) + ' · ' + quota.label + reset}
      </span>
      <span>{estimate !== undefined ? '预计 ' + dollars(estimate) : stats.meanCost !== undefined
        ? '历史均费 ' + dollars(stats.meanCost) + '（' + stats.priced + ' 步）' : '费用未知'}
        {stats.attempts > 0 && ' · 完成 ' + stats.successes + '/' + stats.attempts}
        {stats.meanMs !== undefined && ' · 平均 ' + seconds(stats.meanMs)}</span>
    </>}
  </>
}

export function RateEditor({ rate, change }: { rate: Rate | undefined; change(value?: Rate): void }) {
  const [input, setInput] = useState(rate?.input.toString() ?? '')
  const [output, setOutput] = useState(rate?.output.toString() ?? '')
  const value = { input: Number(input), output: Number(output) }
  return <details className="lumo-routing-rate">
    <summary>{rate ? '编辑费率' : '填写费率'}</summary>
    <small>美元 / 百万 tokens，仅在此浏览器对当前身份和项目的同工具、同模型生效。</small>
    <div className="lumo-routing-fields">
      <label>输入单价<input type="number" min={0} step="any" value={input} onChange={e => setInput(e.target.value)} /></label>
      <label>输出单价<input type="number" min={0} step="any" value={output} onChange={e => setOutput(e.target.value)} /></label>
      <button type="button" disabled={!input || !output || !validRate(value)} onClick={() => change(value)}>保存费率</button>
      {rate && <button type="button" onClick={() => change()}>清除费率</button>}
    </div>
  </details>
}
