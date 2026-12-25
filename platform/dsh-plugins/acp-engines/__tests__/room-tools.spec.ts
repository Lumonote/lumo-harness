import { describe, expect, it, vi } from 'vitest'
import { ROOM_TOOL_LIMIT, diffCounts, mergeRoomTool, resultSummary, roomToolFrom, type RoomTool } from '../src/room-tools.ts'
import { runRoleTurn } from '../src/role-room-turn.ts'

const scope = { realm: 'local', userId: 'me', projectId: 'project' }
const at = (second: number) => `2026-12-04T07:00:0${second}.000Z`

describe('tool activity is reduced to one renderable row per call', () => {
  it('keeps each tool at its first position when later status patches arrive', () => {
    let calls = mergeRoomTool(undefined, { id: 'a', status: 'running' }, 5)
    calls = mergeRoomTool(calls, { id: 'b', status: 'running' }, 10)
    calls = mergeRoomTool(calls, { id: 'a', status: 'completed' }, 12)
    expect(calls.map(tool => tool.textOffset)).toEqual([5, 10])
  })

  it('keeps action, path, diff counts, exit code and result summary from real engine events', () => {
    const patch = roomToolFrom({ toolCallId: 't1', title: '编辑 src/export/orders.ts', kind: 'edit', status: 'completed', at: at(2),
      locations: [{ path: '/w/src/export/orders.ts', line: 38 }],
      diffs: [{ path: '/w/src/export/orders.ts', oldText: 'a\nb\nc', newText: 'a\nb\nc\nd\ne' }],
      exitCode: 0, output: '{"stdout":"24 passed"}' })
    expect(patch).toMatchObject({ id: 't1', kind: 'edit', status: 'completed', path: '/w/src/export/orders.ts', added: 2, removed: 0, exitCode: 0, result: '24 passed', endedAt: at(2) })
  })

  it('counts a scattered multi-hunk edit as an upper bound instead of a fake exact diff', () => {
    expect(diffCounts([{ oldText: 'a\nb\nc\nd', newText: 'x\nb\nc\ny' }])).toEqual({ added: 4, removed: 4 })
    expect(diffCounts([{ oldText: 'a\nb\nc\nd', newText: 'a\nb\nX\nd' }])).toEqual({ added: 1, removed: 1 })
    expect(diffCounts([{ newText: 'a\nb' }])).toEqual({ added: 2, removed: 0 })
    expect(diffCounts(undefined)).toEqual({ added: 0, removed: 0 })
  })

  it('only reports counts that literally appear in the tool output', () => {
    expect(resultSummary('Tests: 24 passed, 2 skipped')).toBe('24 passed · 2 skipped')
    expect(resultSummary('no numbers here')).toBeUndefined()
    expect(resultSummary(undefined)).toBeUndefined()
  })

  it('ignores events without a tool call id', () => {
    expect(roomToolFrom({ title: '读取', at: at(1) })).toBeUndefined()
    expect(roomToolFrom({ toolCallId: '', at: at(1) })).toBeUndefined()
  })

  it('merges updates by id, keeps the first start time and never overwrites known fields with nothing', () => {
    let tools: RoomTool[] | undefined
    tools = mergeRoomTool(tools, roomToolFrom({ toolCallId: 't1', title: '读取 src/a.ts', kind: 'read', status: 'in_progress', at: at(1), locations: [{ path: '/w/src/a.ts' }] })!)
    tools = mergeRoomTool(tools, roomToolFrom({ toolCallId: 't1', status: 'completed', at: at(3) })!)
    expect(tools).toEqual([{ id: 't1', title: '读取 src/a.ts', kind: 'read', status: 'completed', path: '/w/src/a.ts', startedAt: at(1), endedAt: at(3) }])
  })

  it('keeps only the most recent calls so a long turn cannot grow the stored room', () => {
    let tools: RoomTool[] | undefined
    for (let index = 0; index < ROOM_TOOL_LIMIT + 5; ++index) tools = mergeRoomTool(tools, roomToolFrom({ toolCallId: `t${index}`, title: '运行 pnpm test', kind: 'execute', status: 'completed', at: at(1) })!)
    expect(tools).toHaveLength(ROOM_TOOL_LIMIT)
    expect(tools?.[0]?.id).toBe('t5')
  })
})

describe('a role turn forwards tool activity to the coordinator', () => {
  it('reports every tool event of the dispatched turn and stops on turn end', async () => {
    let emit: ((seq: number, event: Record<string, unknown>) => void) | undefined
    const onTool = vi.fn()
    const host = {
      get: () => ({ state: 'idle' }),
      subscribe: (_id: string, _scope: unknown, _after: number, listener: (seq: number, event: Record<string, unknown>) => void) => { emit = listener; return () => {} },
      prompt: () => {
        emit!(1, { type: 'tool.call', toolCallId: 't1', title: '读取 src/todo.mjs', kind: 'read', status: 'in_progress', at: at(1), locations: [{ path: '/w/src/todo.mjs' }] })
        emit!(2, { type: 'tool.update', toolCallId: 't1', status: 'completed', at: at(2) })
        emit!(3, { type: 'message.chunk', role: 'agent', text: 'done', at: at(2) })
        emit!(4, { type: 'turn.ended', stopReason: 'end_turn', at: at(3) })
        return { ok: true }
      },
      cancel: () => {},
    }
    await runRoleTurn(host as never, 'id', scope, 'work', new AbortController().signal, vi.fn(), 5_000, undefined, undefined, onTool)
    expect(onTool).toHaveBeenCalledTimes(2)
    expect(onTool.mock.calls[0]![0]).toMatchObject({ id: 't1', kind: 'read', path: '/w/src/todo.mjs', status: 'in_progress' })
    expect(onTool.mock.calls[1]![0]).toMatchObject({ id: 't1', status: 'completed', endedAt: at(2) })
  })

  it('never replays tool events that arrive before the prompt is dispatched', async () => {
    const onTool = vi.fn()
    const host = {
      get: () => ({ state: 'idle' }),
      subscribe: (_id: string, _scope: unknown, _after: number, listener: (seq: number, event: Record<string, unknown>) => void) => {
        listener(1, { type: 'tool.call', toolCallId: 'old', title: '读取', status: 'completed', at: at(1) })
        return () => {}
      },
      prompt: () => ({ ok: true }),
      cancel: () => {},
    }
    await expect(runRoleTurn(host as never, 'id', scope, 'work', new AbortController().signal, vi.fn(), 50, undefined, undefined, onTool)).rejects.toThrow('超时')
    expect(onTool).not.toHaveBeenCalled()
  })
})
