import type { RoomAppearance } from '../../../acp-engines/src/role-room-model.ts'

// Native color inputs and stored room identities use stable sRGB values across themes.
export const colors = [['蓝色', '#5078d4'], ['绿色', '#33856d'], ['橙色', '#dd7b28'], ['紫色', '#8c61c6'], ['玫红', '#c45778']] as const
export const DEFAULT_APPEARANCE: RoomAppearance = { logo: 'auto', color: colors[0][1] }
