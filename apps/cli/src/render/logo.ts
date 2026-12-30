export type MascotSize = 'small' | 'compact' | 'full'

export const SMALL_MASCOT_LINES = ['  ▄██▄  ', '▄█ ▄▄ █▄', '▀█▄▄▄▄█▀'] as const

export const COMPACT_MASCOT_LINES = [
  '  ▄▄██▀▀██▄▄',
  '▄██▀  ▄▄  ▀██▄',
  '██   ████   ██',
  '▀██▄  ▀▀  ▄██▀',
  '  ▀▀██▄▄██▀▀',
] as const

export const FULL_MASCOT_LINES = [
  '   ▄▄▄██████▄▄▄',
  ' ▄██▀   ▄▄   ▀██▄',
  '███   ██████   ███',
  ' ▀██▄   ▀▀   ▄██▀',
  '   ▀▀▀██████▀▀▀',
] as const

const MARKS = { small: SMALL_MASCOT_LINES, compact: COMPACT_MASCOT_LINES, full: FULL_MASCOT_LINES }

export function mascotLines(size: MascotSize): readonly string[] {
  return MARKS[size]
}

export function mascotWidth(size: MascotSize): number {
  return Math.max(...mascotLines(size).map((line) => line.length))
}

export const COMPACT_LOGO_LINES = COMPACT_MASCOT_LINES
export const MINI_LOGO_GLYPH = '✻'
export const renderLogoLines = mascotLines
