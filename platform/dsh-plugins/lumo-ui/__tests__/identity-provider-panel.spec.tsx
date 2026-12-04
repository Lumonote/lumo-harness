// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { IdentityProviderPanel } from '../src/client/identity-provider-panel.tsx'

afterEach(cleanup)
const provider = { enabled: true, realm: 'realm-a', issuer: 'https://identity.example', client_id: 'client-a', redirect_url: 'https://lumo.example/auth/oidc/callback', allow_signup: false, scim_enabled: true, group_roles: { engineering: ['developer'] }, client_secret: 'hidden-secret', scim_token: 'hidden-token' }
it('shows the current enterprise identity configuration and group roles without rendering credentials', async () => {
 const request = vi.fn().mockResolvedValue(provider)
 render(<IdentityProviderPanel request={request} />)
 await screen.findByText('https://identity.example')
 expect(screen.getByText('client-a')).toBeDefined()
 expect(screen.getByText('engineering')).toBeDefined()
 expect(screen.getByText('developer')).toBeDefined()
 expect(screen.getByText(/\/scim\/v2$/)).toBeDefined()
 expect(screen.queryByText(/hidden-/)).toBeNull()
 expect(request.mock.calls[0]?.[0]).toBe('/lumo/api/identity-provider')
})
it('clears previously displayed configuration when refreshed access is denied', async () => {
 const request = vi.fn().mockResolvedValueOnce(provider).mockRejectedValueOnce(new Error('当前身份没有查看权限'))
 render(<IdentityProviderPanel request={request} />)
 await screen.findByText('https://identity.example')
 fireEvent.click(screen.getByRole('button', { name: '刷新企业身份配置' }))
 await screen.findByRole('alert')
 expect(screen.queryByText('https://identity.example')).toBeNull()
})
it('explains when enterprise identity has not been configured', async () => {
 render(<IdentityProviderPanel request={vi.fn().mockResolvedValue({ enabled: false, realm: 'realm-a' })} />)
 await screen.findByText('当前租户尚未启用企业身份源。')
 expect(screen.getByText(/LUMO_AUTH_IDENTITY_PROVIDERS/)).toBeDefined()
})
