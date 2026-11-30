// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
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
