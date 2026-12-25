/** All custom workspace routes, including creation routes and management aliases. */
export const customSurfaces = ['agents', 'computer', 'collaboration', 'operations', 'skills', 'knowledge', 'design', 'presentation', 'skillhub', 'connectors', 'account', 'market']
const localSurfaces = new Set(['agents', 'computer', 'operations', 'skills', 'knowledge', 'design', 'presentation', 'skillhub', 'market'])
export const acceptanceSurfaces = mode => customSurfaces.filter(surface => mode === 'local' ? localSurfaces.has(surface) : surface !== 'agents' && surface !== 'computer')
export const acceptanceViewports = [
  { name: 'desktop', width: 1440, height: 1000 },
  { name: 'compact', width: 1024, height: 768 },
  { name: 'narrow', width: 390, height: 844 },
]
