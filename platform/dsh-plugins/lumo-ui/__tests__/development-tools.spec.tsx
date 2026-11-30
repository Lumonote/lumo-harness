// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DevelopmentTools } from '../src/client/development-tools.tsx'

afterEach(cleanup)
const engines = [
  { id: 'zcode', label: 'ZCode', protocol: 'acp', available: false, integration: 'community-adapter' as const, homepage: 'https://github.com/william0wang/zcode-acp', reason: '请安装适配器' },
  { id: 'qoder', label: 'Qoder CLI', protocol: 'acp', available: true, integration: 'native' as const, homepage: 'https://docs.qoder.com/cli/acp' },
]
it('starts with an available tool and keeps missing tools searchable with setup instructions', () => {
  render(<DevelopmentTools engines={engines} identity="scope" refresh={vi.fn()} createAgent={vi.fn()} openSession={vi.fn()} />)
  expect(screen.getByRole('region', { name: 'Qoder CLI 配置' })).toBeDefined()
  fireEvent.change(screen.getByLabelText('搜索开发工具'), { target: { value: 'zcode' } })
  fireEvent.click(screen.getByRole('button', { name: /ZCode/ }))
  expect(screen.getByText('社区 ACP 适配器')).toBeDefined()
  expect(screen.getByRole('link', { name: '安装与接入说明' }).getAttribute('href')).toBe(engines[0]!.homepage)
  expect(screen.getByRole('region', { name: 'ZCode 配置' }).textContent).toContain('请安装适配器')
})
