import { useMemo, useState } from 'react'
import type { PromptContext } from '../../../acp-engines/src/prompt-context.ts'
import type { ContextUsage } from '../../../acp-engines/src/session-protocol.ts'
import { ROOM_HISTORY, roomDiscussion, type RoomTurn, type RoomView } from '../../../acp-engines/src/role-room-model.ts'
import { roomBriefPrompt } from '../../../acp-engines/src/room-scenarios.ts'
import { resolveToolModelId, toolDefaultModelId, type ToolConfigModelLike } from '../../../acp-engines/src/tool-model-view.ts'
import { EngineLogo } from './engine-logo.tsx'
import { projectWorkflowStateLabels } from './project-workflow-panel.tsx'
import { clockTime, formatDuration, roomStateLabel } from './room-labels.ts'
import { roomActivityId, toolStateLabel } from './tool-status.ts'
import { ChatButton } from './chat-button.tsx'
import { LinkedRoomPlans } from './room-plan.tsx'
import { RoomMetrics, dollars } from './routing-evidence.tsx'
import { DownIcon, NextIcon } from './chat-icons.tsx'
import './room-insights.css'

export const turnLabel = (room: RoomView, turn: RoomTurn) => turn.mode === 'direct'
  ? `发送给 ${room.roles.find(role => role.id === turn.targetRoleId)?.name ?? '成员'}` : turn.mode === 'relay' ? '角色接力' : '团队讨论'

interface EventRow {
  id: string; title: string; detail: string; state: string; label: string; roleId?: string | undefined
  time?: string | undefined; duration?: string
}
const references = (input: PromptContext, names: string[] = []) => [...(input.files ?? []), ...(input.skills ?? []), ...names].join(' · ')
const usageText = ({ used, size }: ContextUsage) => `${used.toLocaleString('en-US')} / ${size.toLocaleString('en-US')} tokens`

function trajectory(room: RoomView) {
  const rounds = room.turns.map((turn, index) => {
    const id = `turn:${turn.id}`
    const rows: EventRow[] = [{ id, title: '用户消息', time: turn.createdAt,
      detail: [turn.text, references(turn, turn.attachments?.map(file => file.name)), ...turn.notices ?? [], turn.error].filter(Boolean).join(' · '), state: turn.state, label: roomStateLabel(turn.state) }]
    for (const step of turn.steps) {
      const roleId = step.roleId
      rows.push({ id: roomActivityId(turn.id, roleId), title: step.purpose === 'summary' ? '汇总' : '回复', roleId,
        time: step.startedAt, duration: formatDuration(step.startedAt, step.endedAt), state: step.state, label: roomStateLabel(step.state),
        detail: [step.error, step.text, step.truncated && '回复已截断', step.engineId,
          step.modelId && (step.modelSource === 'session' ? '会话选型 ' : '模型 ') + step.modelId,
          step.totalTokens !== undefined && `本步 ${step.totalTokens.toLocaleString()} tokens`,
          step.costUsd !== undefined && `本步费用 ${dollars(step.costUsd)}`,
          step.contextUsage && `上下文已用 ${usageText(step.contextUsage)}`].filter(Boolean).join(' · ') })
      for (const tool of step.tools ?? []) rows.push({ id: roomActivityId(turn.id, roleId, tool.id), roleId, title: tool.title, time: tool.startedAt,
        duration: formatDuration(tool.startedAt, tool.endedAt), state: tool.status, label: toolStateLabel(tool.status),
        detail: [tool.added ? `+${tool.added}` : '', tool.removed ? `−${tool.removed}` : '', tool.path, tool.result, tool.exitCode !== undefined ? `退出码 ${tool.exitCode}` : ''].filter(Boolean).join(' · ') })
    }
    return { id, heading: `第 ${index + 1} 轮 · ${turnLabel(room, turn)}`, createdAt: turn.createdAt, rows }
  }).reverse()
  for (const run of room.workflows ?? []) {
    const id = `workflow:${run.id}`
    const rows: EventRow[] = [{ id, title: '项目目标', time: run.createdAt, detail: [run.goal, references(run), run.error].filter(Boolean).join(' · '), state: run.state, label: projectWorkflowStateLabels[run.state]! }]
    if (run.handoff) rows.push({ id: `${id}:handoff`, title: '移交项目', time: run.updatedAt, detail: run.handoff.project, state: 'managed', label: run.handoff.plan ? '已确认' : '等待回执' })
    else for (const task of run.tasks) rows.push({ id: `${id}:${task.id}`, roleId: task.roleId, title: task.title, detail: task.error || task.reply || task.instruction,
      state: task.state, label: projectWorkflowStateLabels[task.state]! })
    for (const result of run.results) rows.push({ id: `${id}:check:${result.id}`, title: `验收 · ${[result.command, ...result.args].join(' ')}`,
      detail: [result.exitCode === null ? '' : `退出码 ${result.exitCode}`, result.output, result.truncated && '输出已截断'].filter(Boolean).join(' · '), time: result.startedAt, duration: formatDuration(result.startedAt, result.finishedAt),
      state: result.state, label: projectWorkflowStateLabels[result.state]! })
    if (run.review) rows.push({ id: `${id}:review:${run.review.roleId}`, roleId: run.review.roleId, title: '独立评审', detail: run.review.summary,
      state: run.review.verdict, label: run.review.verdict === 'approved' ? '评审通过' : '需要修改' })
    rounds.push({ id, heading: `项目流程 · ${run.goal}`, createdAt: run.createdAt, rows })
  }
  return rounds.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
}

export function RoomTrajectory({ room, locate }: { room: RoomView; locate(id: string): void }) {
  const [query, setQuery] = useState(''), [member, setMember] = useState('')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const needle = query.trim().toLowerCase()
  const events = useMemo(() => trajectory(room), [room])
  const roles = new Map(room.roles.map(role => [role.id, role]))
  const rounds = events.map(round => ({ ...round, rows: round.rows.filter(row => {
    if (member && member !== row.roleId) return false
    if (!needle) return true
    const role = row.roleId && roles.get(row.roleId)
    return [role && role.name, role && role.engineId, round.heading, row.title, row.detail, row.label].join(' ').toLowerCase().includes(needle)
  }) })).filter(round => round.rows.length)
  const count = rounds.reduce((sum, round) => sum + round.rows.length, 0)
  const isOpen = (round: typeof rounds[number], index: number) => expanded[round.id] ?? (index < 3 || !!(needle || member))
  const allOpen = rounds.every(isOpen)
  const toggleLabel = allOpen ? '收起所有轮次' : '展开所有轮次'
  return <section className="lumo-room-insights" aria-label="群组轨迹">
    <div className="lumo-trace-controls" role="toolbar" aria-label="轨迹工具栏">
      <input type="search" aria-label="搜索轨迹" placeholder="搜索消息、工具或结果" value={query} onChange={event => { setQuery(event.target.value); setExpanded({}) }} />
      <select aria-label="筛选轨迹成员" value={member} onChange={event => { setMember(event.target.value); setExpanded({}) }}><option value="">全部成员</option>{room.roles.map(role => <option key={role.id} value={role.id}>{role.name}</option>)}</select>
      <ChatButton type="button" variant="ghost" title={toggleLabel} aria-label={toggleLabel} aria-expanded={allOpen && !!count} disabled={!count}
        onClick={() => setExpanded(Object.fromEntries(rounds.map(round => [round.id, !allOpen])))}><DownIcon size={15} /><span>轮次</span></ChatButton>
      <small>{count} 条</small>
    </div>
    <LinkedRoomPlans room={room}/>
    <section aria-label="轨迹时间线" className="lumo-trace-list">
      {!count ? <p role="status">{member || needle ? '没有匹配的轨迹。' : '暂无群组活动。'}</p> : null}
      {rounds.map((round, index) => <details key={round.id} open={isOpen(round, index)}>
        <summary onClick={event => { event.preventDefault(); setExpanded({ ...expanded, [round.id]: !isOpen(round, index) }) }}>{round.heading} <small>{round.rows.length} 条</small></summary>
        {round.rows.map(row => {
          const role = row.roleId && roles.get(row.roleId)
          const title = role ? `${role.name} · ${row.title}` : row.title
          return <div className="lumo-trace-entry" key={row.id}>
          <button type="button" data-state={row.state} onClick={() => locate(row.id)} title={`定位到对话：${title}`}>
            <time dateTime={row.time}>{clockTime(row.time)}</time><span className="lumo-trace-dot" />
            <span><strong>{role ? <><span>{role.name}</span> · </> : null}{row.title}</strong>{row.detail ? <span>{row.detail}</span> : null}</span>
            <small>{row.label}{row.duration ? ` · ${row.duration}` : ''}</small><NextIcon size={14} />
          </button>
          <details className="lumo-trace-more">
            <summary title="记录详情" aria-label={`记录详情：${title}`}><DownIcon size={14} /></summary>
            <div><small>{[clockTime(row.time), role && role.engineId, row.label, row.duration].filter(Boolean).join(' · ')}</small>
              <p>{title}</p>{row.detail ? <p>{row.detail}</p> : null}</div>
          </details>
          </div>
        })}
      </details>)}
    </section>
  </section>
}

function MemberUsage({ room }: { room: RoomView }) {
  const readings = new Map<string, { usage: ContextUsage; round: number }>()
  room.turns.forEach((turn, index) => {
    for (const step of turn.steps) if (step.contextUsage) readings.set(step.roleId, { usage: step.contextUsage, round: index + 1 })
  })
  return <section className="lumo-member-usage" aria-label="成员上下文用量">
    <h3>上下文用量 <small>各成员最近上报</small></h3>
    {!readings.size ? <small>暂无成员上报上下文窗口用量</small> : room.roles.map(role => {
      const reading = readings.get(role.id)
      const percent = reading && `${Math.round(reading.usage.used / reading.usage.size * 100)}%`
      return <div key={role.id}><span>{role.name}</span>{reading ? <>
        <small>第 {reading.round} 轮 · {usageText(reading.usage)}</small>
        <meter min={0} max={reading.usage.size} value={reading.usage.used} aria-label={`${role.name}上下文已用 ${percent}`} />
        <span>{percent}</span>
      </> : <small>未上报</small>}</div>
    })}
  </section>
}

export function RoomContext({ room, text, context, attachments, toolConfig }: {
  room: RoomView; text: string; context: PromptContext; attachments: string[]; toolConfig(engine: string): ToolConfigModelLike | undefined
}) {
  const latest = room.turns.at(-1)
  const live = latest?.state === 'running' ? latest : undefined
  const { recentDiscussion: history, currentReplies } = roomDiscussion(room, live)
  const offset = room.turns.length - history.length - (live ? 1 : 0)
  const answers = (items: typeof currentReplies) => items.map((answer, index) => <p key={index}>
    <strong>{answer.role}</strong>　{answer.text}{answer.truncated ? '…（已截断）' : ''}
  </p>)
  const draftRefs = references(context, attachments)
  const sources = [
    ...room.turns.filter(turn => turn !== live).map((turn, index) => ({ label: `第 ${index + 1} 轮`, refs: references(turn, turn.attachments?.map(file => file.name)) })),
    ...(room.workflows ?? []).map(run => ({ label: `项目流程 · ${run.goal}`, refs: references(run) })),
  ].filter(source => source.refs)
  return <section className="lumo-room-insights lumo-room-context" aria-label="群组上下文">
    <MemberUsage room={room} />
    <RoomMetrics room={room} />
    <LinkedRoomPlans room={room} memory/>
    <h3>工作区</h3><code>{room.cwd}</code>
    {room.brief ? <><h3>协作目标与交付要求</h3><p>{roomBriefPrompt(room.brief)}</p></> : null}
    {room.handoff ? <><h3>承接的话题摘要</h3><p>{room.handoff.summary}</p></> : null}
    <h3>成员与职责 <small>{room.roles.length} 位</small></h3>
    {room.roles.map(role => {
      const config = toolConfig(role.engineId)
      const model = resolveToolModelId(config, room.sessionModels?.[role.id]?.currentModelId ?? role.modelId) ?? toolDefaultModelId(config)
      return <details key={role.id}><summary><EngineLogo engineId={role.engineId} small /> {role.name}{role.id === room.coordinatorId ? ' · 协调助理' : ''} <small>{role.engineId} · {model ?? '工具默认模型'}</small></summary>
        <p>{role.instruction}</p>{role.skills?.length ? <small>技能 · {role.skills.join('、')}</small> : null}</details>
    })}
    {live ? <section aria-label="本轮共享内容">
      <h3>本轮共享内容 <small>第 {room.turns.length} 轮 · {turnLabel(room, live)}</small></h3>
      <p>{live.text}</p><small>{references(live, live.attachments?.map(file => file.name))}</small>
      {answers(currentReplies)}
    </section> : null}
    <h3>{live ? '本轮引用的历史' : '下轮共享讨论'} <small>最近 {history.length} / {ROOM_HISTORY.turns} 轮</small></h3>
    <small>仅含用户消息和已完成的公开答复，每条历史答复最多 {ROOM_HISTORY.answerLength.toLocaleString('en-US')} 字符。各成员的引擎会话另有历史。</small>
    {history.map((item, index) => <details key={room.turns[offset + index]!.id} open={index === history.length - 1}>
      <summary>第 {offset + index + 1} 轮 · {item.question || '附件或引用消息'}</summary>
      {item.answers.length ? answers(item.answers) : <small>本轮没有已完成的公开答复。</small>}
    </details>)}
    {sources.length ? <><h3>历史引用</h3><small>历史文件、技能与附件不会自动附加到下一轮。</small>
      {sources.map((source, index) => <p key={index}>{source.label}　{source.refs}</p>)}</> : null}
    {text || draftRefs ? <><h3>待发送草稿</h3>{text ? <p>{text}</p> : null}<small>{draftRefs}</small></> : null}
  </section>
}
