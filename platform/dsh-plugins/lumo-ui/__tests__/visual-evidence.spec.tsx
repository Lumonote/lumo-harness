// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ApiError } from '../src/client/api.ts'
import { analyzePlan, blankNode, newPlan, type Plan } from '../src/client/project-plan.ts'
import { PlanEvidence } from '../src/client/plan-evidence.tsx'

afterEach(cleanup)

const actor = { userId: 'reviewer', realm: 'test' }
const digest = 'a'.repeat(64)
const commit = 'f'.repeat(40)
const proof = { id: 'attached', name: 'screen.png', sha256: digest, task_id: 'task', run_id: 'run', realm: 'test', status: 'ready' }
const plan: Plan = {
  id: 'web', source: 'draft', room: '', project: 'p', owner: 'owner', revision: 1, active: true, updated: '2026-12-22T04:00:00Z',
  spec: { ...newPlan(), nodes: [{ ...blankNode('mobile'), title: '移动端页面' }] },
  bindings: { mobile: { task: 'task', run: 'run', attempt: 2, worker: 'agent:worker', state: 'RUNNING', business: 'EXECUTING' } },
}

function display(mode: 'ok' | 'viewer' | 'withdrawn' | 'ambiguous' | 'video' | 'changed' | 'different-run' | 'foreign' | 'trace') {
  let artifactReads = 0
  const upload = vi.fn()
  const task = { id: 'task', realm: 'test', title: '移动端页面', state: 'RUNNING', business_state: 'EXECUTING', scheduler_task_id: 'run',
    project_id: 'p', assignee_worker_id: 'agent:worker', access: mode === 'viewer' ? 'viewer' : 'contributor' }
  const run = { id: 'run', realm: 'test', task_id: 'task', attempt: 2, worker_id: 'agent:worker', state: 'RUNNING', scheduler_task_id: 'run' }
  const request = vi.fn(async (url: string, init: RequestInit = {}) => {
    if (url.endsWith('/delegations/task')) return task
    if (url.endsWith('/runs')) return { runs: mode === 'different-run' && artifactReads ? [{...run, id: 'later', attempt: 3}, run] : [run] }
    if (url.endsWith('/audit')) return { events: [{
      id: digest, event: 'candidate_observed', actor: 'reviewer', created_at: '2026-12-22T03:00:00Z',
      detail: { state: 'passed', attempt: 1, ci_attempt: 2, scope: 'github_merge_group', private: 'sensitive-check-data' },
    }] }
    if (url.endsWith('/artifacts')) {
      if (init.method === 'POST') {
        const name = new Headers(init.headers).get('X-Lumo-File-Name')
        upload(url, JSON.parse(String(init.body)), name)
        if (mode === 'ambiguous') throw new Error('response lost')
        return { id: 'note', name, sha256: digest, status: 'ready', task_id: 'task', run_id: 'run', realm: 'test' }
      }
      artifactReads++
      if (mode === 'withdrawn' && artifactReads > 1) return { artifacts: [] }
      if (mode === 'changed' && artifactReads > 1) return { artifacts: [{ ...proof, sha256: '8'.repeat(64) }] }
      if (mode === 'foreign' && artifactReads > 1) return { artifacts: [{ ...proof, realm: 'other' }] }
      return { artifacts: [{ ...proof, name: mode === 'video' ? 'demo.mp4' : mode === 'trace' ? 'trace.zip' : proof.name }] }
    }
    throw new ApiError(404, null, 'none')
  })
  const refresh = vi.fn()
  render(<PlanEvidence actor={actor} plan={plan} request={request as never} row={analyzePlan(plan).rows[0]!}
    task="task" refresh={refresh} editable />)
  return { upload, refresh }
}

const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
async function enter() {
  fireEvent.click(await screen.findByText('记录页面与视频反馈'))
  fill('证据附件', proof.id)
  fill('被测提交 SHA', commit)
  fill('页面路由', '/orders')
  fill('浏览器与版本', 'Chromium 131')
  fill('实际宽度（CSS px）', '390')
  fill('实际高度（CSS px）', '844')
  fill('观察记录', '标题覆盖了提交按钮。')
}

it('labels a prior queue observation as historical while keeping its audit reference searchable', async () => {
  display('viewer')
  const log = await screen.findByText(/历史代码核验 · 合并队列 · 当时通过/)
  expect(log.textContent).toContain('审计凭据 ' + digest)
  expect(log.textContent).toContain('当前结果请在交付页重新核验')
  expect(log.textContent).not.toContain('sensitive-check-data')
  expect(screen.queryByText(/代码验证 · 通过/)).toBeNull()
})

it('archives explicit manual feedback as a scoped artifact without granting CI or approval', async () => {
  const { upload, refresh } = display('ok')
  await enter()
  expect(upload).not.toHaveBeenCalled()
  fill('页面路由', '/orders?token=private')
  fireEvent.click(screen.getByText('保存为任务附件'))
  await screen.findByText(/请填写完整提交 SHA/)
  expect(upload).not.toHaveBeenCalled()
  fill('页面路由', '/orders')
  fireEvent.click(screen.getByText('保存为任务附件'))
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  expect(screen.getByText(/反馈已保存为任务附件/)).toBeTruthy()
  expect(upload).toHaveBeenCalledWith('/lumo/api/tasks/task/runs/run/artifacts', {
    kind: 'lumo-visual-observation-v1', source: 'manual', task_id: 'task', run_id: 'run', project_id: 'p',
    attempt: 2, commit, route: '/orders', css_viewport: { width: 390, height: 844 }, browser: 'Chromium 131',
    note: '标题覆盖了提交按钮。', attachment: { kind: 'screenshot', id: 'attached', sha256: digest },
  }, expect.stringMatching(/^visual-f{12}-.+\.json$/u))
})

it('binds video feedback to the selected frame', async () => {
  const { upload } = display('video')
  await enter()
  fill('帧时间（毫秒）', '8350')
  fireEvent.click(screen.getByText('保存为任务附件'))
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(1))
  expect(upload.mock.calls[0]?.[1].attachment).toEqual({ id: 'attached', sha256: digest, kind: 'video', frame_ms: 8350 })
})

it('records a trace by its immutable reference only', async () => {
  const { upload } = display('trace')
  await enter()
  fireEvent.click(screen.getByText('保存为任务附件'))
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(1))
  expect(upload.mock.calls[0]?.[1].attachment).toEqual({ id: 'attached', sha256: digest, kind: 'trace' })
})

it.each(['withdrawn', 'changed', 'different-run', 'foreign'] as const)('rechecks %s before upload', async mode => {
  const { upload } = display(mode)
  await enter()
  fireEvent.click(screen.getByText('保存为任务附件'))
  await screen.findByText(/运行、附件版本或权限已变化/)
  expect(upload).not.toHaveBeenCalled()
})

it('requires contribution access and never retries an unknown write', async () => {
  display('viewer')
  await screen.findByText(/screen.png/)
  expect(screen.queryByText('记录页面与视频反馈')).toBeNull()
  cleanup()
  const { upload } = display('ambiguous')
  await enter()
  fireEvent.click(screen.getByText('保存为任务附件'))
  await screen.findByText(/未确认归档结果/)
  fireEvent.click(screen.getByText('保存为任务附件'))
  expect(upload).toHaveBeenCalledTimes(1)
})
