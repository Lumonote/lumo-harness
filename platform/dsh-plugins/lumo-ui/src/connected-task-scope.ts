import { createHash } from 'node:crypto'

/** Remote project IDs are unique only within their server/account connection. */
export const connectedTaskProjectScope = (connectionId: string, projectId: string): string =>
  `connected:${createHash('sha256').update(JSON.stringify([connectionId, projectId])).digest('hex')}`
