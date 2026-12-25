import { FishLogo } from '@deepseek-ai/dsh-client-ui-primitives'
import { ENGINE_LOGOS } from './engine-logo-assets.ts'
import { EXTRA_ENGINE_LOGOS } from './engine-logo-extra.ts'
import './engine-logo.css'

const LOGOS: Readonly<Record<string, { src: string; monochrome: boolean }>> = { ...ENGINE_LOGOS, ...EXTRA_ENGINE_LOGOS }

/** Stable per-engine hue so a tool without a vendored brand mark still gets its own recognizable tile. */
const TILE_HUES = [210, 262, 320, 152, 28, 190, 96, 350]
const tileHue = (id: string): number => {
  let hash = 0
  for (const character of id) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) >>> 0
  return TILE_HUES[hash % TILE_HUES.length]!
}
const tileLabel = (id: string): string => id.split(/[-._]/u).filter(Boolean).slice(0, 2).map(part => part[0]!.toUpperCase()).join('')

/** Decorative: the adjacent engine or Agent name supplies the accessible label. */
export const EngineLogo = ({ engineId, small = false }: { engineId: string; small?: boolean }) => {
  const brand = engineId === 'codex-acp' ? 'codex' : engineId === 'deepseek-harness' ? 'deepseek' : engineId === 'claude-desktop' ? 'claude-code' : engineId
  const logo = Object.hasOwn(LOGOS, brand) ? LOGOS[brand] : undefined
  return <span className={`lumo-engine-logo${small ? ' lumo-engine-logo-small' : ''}`} data-engine-logo={logo || brand === 'deepseek' ? brand : 'tile'} aria-hidden="true">
    {brand === 'deepseek' ? <FishLogo /> : logo ? logo.monochrome
      ? <span className="lumo-engine-logo-mask" style={{ maskImage: `url("${logo.src}")`, WebkitMaskImage: `url("${logo.src}")` }} />
      : <img src={logo.src} alt="" width={24} height={24} draggable={false} />
      : <span className="lumo-engine-logo-tile" style={{ background: `hsl(${tileHue(brand)} 68% 48%)` }}>{tileLabel(brand) || '?'}</span>}
  </span>
}
