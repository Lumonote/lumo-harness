import { serverOrigin } from './server-book.ts'

export const localWorkspaceLink = 'lumo-workspace://local/'
export function desktopWorkspaceMode(): 'local' | 'server' | null {
  const shell = window as Window & { __LUMO_DESKTOP__?: boolean; __LUMO_SERVER_DESKTOP__?: boolean }
  return shell.__LUMO_SERVER_DESKTOP__ === true ? 'server' : shell.__LUMO_DESKTOP__ === true ? 'local' : null
}
export function serverWorkspaceLink(origin: string, desktop: boolean): string {
  const normalized = serverOrigin(origin)
  return desktop ? `lumo-workspace://server/?origin=${encodeURIComponent(normalized)}` : `${normalized}/auth/login`
}
