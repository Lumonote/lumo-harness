// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SkillHubLifecyclePanel } from '../src/client/skillhub-lifecycle-panel.tsx'

afterEach(cleanup)
const oldDigest = `sha256:${'a'.repeat(64)}`, newDigest = `sha256:${'b'.repeat(64)}`
const item = { kind: 'skill', id: 'review', version: oldDigest, approvedDigest: oldDigest, installedDigest: oldDigest, state: 'installed', commands: ['review'], provenance: 'skillhub-cli-unverified' }
const plan = { id: 'review', planId: 'plan-1', baseDigest: oldDigest, targetDigest: newDigest, version: newDigest, previousCommands: ['review'], commands: ['review'], dependencies: [{ kind: 'agent', id: 'agent-1', label: '审核专家' }], expiresAt: '2099-01-01T00:00:00.000Z', provenance: 'skillhub-cli-unverified' }
const open = () => fireEvent.click(screen.getByRole('button', { name: '管理安装版本' }))

it('requires explicit digest approval after showing affected expert references', async () => {
  const request = vi.fn().mockResolvedValueOnce({ items: [item], canManage: true }).mockResolvedValueOnce(plan).mockResolvedValueOnce({ items: [{ ...item, approvedDigest: newDigest, installedDigest: newDigest }] })
  const changed = vi.fn()
  render(<SkillHubLifecyclePanel request={request} onChanged={changed} />); open()
  fireEvent.click(await screen.findByRole('button', { name: '预览升级 review' }))
  await screen.findByText('专家：审核专家')
  expect(request).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByRole('button', { name: '批准并应用此摘要' }))
  await screen.findByText('已应用批准的内容版本。')
  expect(request).toHaveBeenLastCalledWith('/lumo/api/skillhub/apply-upgrade', { method: 'POST', body: JSON.stringify({ planId: 'plan-1', expectedDigest: newDigest, baseDigest: oldDigest }) })
  expect(changed).toHaveBeenCalledTimes(1)
})

it('confirms removal with the current approved digest and shows dependency rejection without retry', async () => {
  const request = vi.fn().mockResolvedValueOnce({ items: [item], canManage: true }).mockRejectedValueOnce(new Error('仍被审核专家引用'))
  render(<SkillHubLifecyclePanel request={request} />); open()
  fireEvent.click(await screen.findByRole('button', { name: '卸载 review' }))
  expect(request).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: '确认卸载 review' }))
  await screen.findByText('仍被审核专家引用')
  expect(request).toHaveBeenLastCalledWith('/lumo/api/skillhub/uninstall', { method: 'POST', body: JSON.stringify({ id: 'review', kind: 'skill', expectedDigest: oldDigest }) })
  expect(request).toHaveBeenCalledTimes(2)
})

it('discards a preview arriving after the installed catalog revision changes', async () => {
  let resolve!: (value: unknown) => void
  const request = vi.fn().mockResolvedValueOnce({ items: [item], canManage: true }).mockReturnValueOnce(new Promise(done => { resolve = done })).mockResolvedValueOnce({ items: [], canManage: true })
  const view = render(<SkillHubLifecyclePanel request={request} revision="old" />); open()
  fireEvent.click(await screen.findByRole('button', { name: '预览升级 review' }))
  view.rerender(<SkillHubLifecyclePanel request={request} revision="new" />)
  await act(async () => resolve(plan))
  expect(screen.queryByRole('button', { name: '批准并应用此摘要' })).toBeNull()
})
