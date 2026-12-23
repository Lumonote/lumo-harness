// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RunTreePanel } from '../src/client/run-tree-panel.tsx'
import { emptyFilter, historyRows, selectedBranch, TaskControls, type RunTreeTask } from '../src/client/run-history.tsx'
import { buildRunTree, type RunTreeNode } from '../../../shared/seam-contracts/run-tree.ts'

const task: RunTreeTask = { id: 't1', title: '任务一', project_id: 'project', state: 'FAILED', assignee_user_id: 'user', created_at: '', updated_at: '' }
const nodes: RunTreeNode[] = [
  { id: 'task:t1', kind: 'task', title: '任务一', status: 'failed', askIds: [] },
  { id: 'run:r1', parentId: 'task:t1', kind: 'run', title: '第一次运行', status: 'failed', askIds: [], sessionId: 'session.one', startedAt: '2026-12-23T00:00:00Z', endedAt: '2026-12-23T00:00:08Z' },
  { id: 'subagent:a', parentId: 'run:r1', kind: 'subagent', title: '设计', model: 'model-a', status: 'failed', askIds: [] },
  { id: 'subagent:b', parentId: 'run:r1', kind: 'subagent', title: '实施', model: 'model-b', status: 'succeeded', askIds: [] },
  { id: 'subagent:orphan', kind: 'subagent', title: '独立', model: 'model-b', status: 'succeeded', askIds: [] },
]
let container: HTMLDivElement, root: Root
const click = (selector: string) => act(async () => container.querySelector<HTMLButtonElement>(selector)!.click())
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); container = document.createElement('div'); root = createRoot(container) })
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals() })

describe('run history', () => {
  it('keeps the matching ancestor path and rejects sibling matches and unrelated agent models', () => {
    const roots = buildRunTree(nodes)
    const filtered = { ...emptyFilter, project: 'project', model: 'model-b', status: 'succeeded' }
    const { rows } = historyRows([task], roots, filtered)
    expect(rows).toHaveLength(1)
    const forest = rows.map(row => row.item)
    expect(selectedBranch(forest, 'subagent:b').map(node => node.id)).toEqual(['task:t1', 'run:r1', 'subagent:b'])
    expect(selectedBranch(forest, 'subagent:a')).toEqual([])
    expect(historyRows([task], roots, { ...filtered, status: 'failed' }).rows).toHaveLength(0)
    expect(historyRows([], roots, filtered).rows).toHaveLength(0)
    expect(historyRows([], roots, emptyFilter).rows.map(row => row.item.node.id)).toEqual(['subagent:orphan'])
  })

  it('reads changes on demand, closes stale details and only synchronizes one task page', async () => {
    const fetch = vi.fn(async (path: string) => {
      if (path === '/lumo/api/run-tree') return Response.json({ seq: 1, nodes })
      if (path === '/lumo/api/diff-review?session=session.one') return Response.json({ session_ref: 'session.one', entries: [] })
      return Response.json({ runs: [], asks: [] })
    })
    vi.stubGlobal('fetch', fetch)
    const tasks = [task, { ...task, id: 't2', title: '任务二' }]
    const retry = vi.fn(async () => {})
    await act(async () => root.render(<RunTreePanel tasks={tasks} retry={retry} limit={1} />))
    expect(fetch.mock.calls.map(([url]) => url)).not.toContain('/lumo/api/tasks/t2/runs')
    await click('[data-node-kind=run] .lumo-run-tree-node')
    expect(container.querySelector('aside')?.textContent).toContain('8.0 s')
    expect(container.textContent).not.toContain('重试任务')
    expect(fetch.mock.calls.some(([url]) => url.includes('diff-review'))).toBe(false)
    await click('aside .lumo-small')
    expect(container.textContent).toContain('此会话暂无工具级编辑记录')
    await click('.lumo-run-parent')
    expect(container.querySelector('.lumo-diff-review')).toBeNull()
    await click('.lumo-run-history-actions button')
    expect(retry).not.toHaveBeenCalled()
    await click('.lumo-confirm button')
    expect(retry).toHaveBeenCalledWith(task)
    await click('[aria-label="任务历史下一页"]')
    expect(container.querySelector('aside')).toBeNull()
    expect(container.textContent).toContain('任务二')
    expect(fetch.mock.calls.map(([url]) => url)).toContain('/lumo/api/tasks/t2/runs')
  })

  it('keeps business-final and approval tasks read only and requires confirmation to cancel', async () => {
    const action = vi.fn(async () => {})
    const actions = { retry: action, reassign: action, cancel: action }
    await act(async () => root.render(<TaskControls task={{ ...task, access: 'viewer' }} actions={actions} allowChanges />))
    expect(container.querySelector('button')).toBeNull()
    for (const business_state of ['DONE', 'IN_REVIEW', 'REJECTED', 'ARCHIVED']) {
      await act(async () => root.render(<TaskControls task={{ ...task, business_state }} actions={actions} allowChanges />))
      expect(container.querySelector('button')).toBeNull()
    }
    await act(async () => root.render(<TaskControls task={{ ...task, state: 'RUNNING' }} actions={actions} allowChanges />))
    await click('button')
    expect(action).not.toHaveBeenCalled()
    await click('.lumo-confirm button')
    expect(action).toHaveBeenCalledTimes(1)
  })
})
