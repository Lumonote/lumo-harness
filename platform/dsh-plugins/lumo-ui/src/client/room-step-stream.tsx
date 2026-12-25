import { Fragment } from 'react'
import type { RoomStep } from '../../../acp-engines/src/role-room-model.ts'
import type { RoomTool } from '../../../acp-engines/src/room-tools.ts'
import { AgentMarkdown } from './agent-chat-message.tsx'
import { RoomToolRows } from './room-tool-rows.tsx'
import './room-step-stream.css'

// Adjacent calls share one disclosure. Never split an unfinished fenced code block.
// Legacy steps have no offsets, so keep their calls together before the reply.
export function roomStreamParts(text: string, tools: readonly RoomTool[]) {
  const parts: { offset: number; tools: RoomTool[] }[] = []
  let previous = 0
  for (const tool of tools) {
    const cursor = tool.textOffset ?? 0
    if (!Number.isSafeInteger(cursor) || cursor < previous || cursor > text.length) return [{ offset: 0, tools }]
    if (cursor !== previous && text.slice(previous, cursor).trim()) {
      const fences = text.slice(previous, cursor).match(/^ {0,3}(?:`{3,}|~{3,})/gmu)
      if (!fences || fences.length % 2 === 0) previous = cursor
    }
    if (parts.at(-1)?.offset !== previous) parts.push({ offset: previous, tools: [] })
    parts.at(-1)!.tools.push(tool)
  }
  return parts
}

export function RoomStepStream({ step, ...props }: {
  step: RoomStep; cwd: string; jump: string; activityId(id: string): string; inspect?: ((id: string) => void) | undefined
}) {
  const parts = roomStreamParts(step.text, step.tools ?? [])
  const rest = step.text.slice(parts.at(-1)?.offset ?? 0)
  return <>
    {parts.map(({ offset, tools }, index) => {
      const text = step.text.slice(parts[index - 1]?.offset ?? 0, offset)
      return <Fragment key={offset}>
        {text.trim() ? <AgentMarkdown text={text} /> : null}
        <RoomToolRows {...props} tools={tools} />
      </Fragment>
    })}
    {rest.trim() ? <AgentMarkdown text={rest} streaming={step.state === 'running'} /> : null}
  </>
}
