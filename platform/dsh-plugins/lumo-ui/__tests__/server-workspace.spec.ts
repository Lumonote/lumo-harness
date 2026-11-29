// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { serverWorkspaceLink, desktopWorkspaceMode, localWorkspaceLink } from '../src/client/server-workspace.ts'

afterEach(() => { delete (window as any).__LUMO_DESKTOP__; delete (window as any).__LUMO_SERVER_DESKTOP__ })

it('opens the platform login in the browser and delegates desktop mode to the native shell', () => {
  expect(serverWorkspaceLink('https://TEAM.example/', false)).toBe('https://team.example/auth/login')
  expect(serverWorkspaceLink('http://127.0.0.1:4173', true)).toBe('lumo-workspace://server/?origin=http%3A%2F%2F127.0.0.1%3A4173')
  expect(localWorkspaceLink).toBe('lumo-workspace://local/')
})

it('distinguishes the remote desktop window from the local runtime and a browser', () => {
  expect(desktopWorkspaceMode()).toBe(null)
  ;(window as any).__LUMO_DESKTOP__ = true
  expect(desktopWorkspaceMode()).toBe('local')
  delete (window as any).__LUMO_DESKTOP__
  ;(window as any).__LUMO_SERVER_DESKTOP__ = true
  expect(desktopWorkspaceMode()).toBe('server')
})

it.each(['https://user:password@team.example', 'https://team.example/?token=private', 'http://remote.example', 'javascript:alert(1)'])('rejects invalid switching destinations: %s', origin => {
  expect(() => serverWorkspaceLink(origin, true)).toThrow()
})
