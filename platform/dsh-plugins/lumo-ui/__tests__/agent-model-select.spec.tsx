// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentModelSelect } from '../src/client/agent-model-select.tsx'

afterEach(cleanup)
const models = { source: 'config' as const, configId: 'model', currentModelId: 'default', availableModels: [
  { id: 'default', name: 'Default', description: 'provider/concrete-model' },
  { id: 'provider/fast', name: 'Fast', description: 'Provider fast model' },
] }
it('shows the actual model identifier and engine-provided default description', () => {
  render(<AgentModelSelect models={models} onChange={() => {}} />)
  expect(screen.getByRole('option', { name: 'Fast · provider/fast' })).toBeTruthy()
  expect(screen.getByRole('option', { name: /Default.*provider\/concrete-model/ })).toBeTruthy()
})
it('prefers the live current model to an outdated saved role choice', () => {
  render(<AgentModelSelect models={models} value="old-choice" onChange={() => {}} />)
  expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('default')
})
it('keeps an explicit default preference when creating a role', () => {
  render(<AgentModelSelect models={models} allowDefault value="" onChange={() => {}} />)
  expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('')
})
it.each([true, false])('shows a single label for formatting variants and sends the exact ID (compact=%s)', compact => {
  const change = vi.fn()
  const options = [
    { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' },
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra' },
    { id: 'custom-local:GPT-6.3-Astra', name: 'GPT-6.3-Astra' },
  ]
  render(<AgentModelSelect compact={compact} models={{ source: 'legacy', currentModelId: 'gpt-6.3-astra', availableModels: options }} onChange={change} />)
  const select = screen.getByRole('combobox') as HTMLSelectElement
  expect(select.title).toBe('GPT-6.3-Astra')
  expect([...select.options].map(option => option.text)).toEqual(['GPT-6.3-Astra', 'GPT-6.1 Terra', 'GPT-6.3-Astra · custom-local:GPT-6.3-Astra'])
  fireEvent.change(select, { target: { value: 'gpt-6.1-terra' } })
  expect(change).toHaveBeenCalledExactlyOnceWith('gpt-6.1-terra')
})
