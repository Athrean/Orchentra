export const MINI_LOGO_GLYPH = '✻'

// One character per pixel: B body, W white patch, '.' water. Two pixel rows
// make one terminal row, so every pose has an even number of rows.
const BODY = [
  '......BB........',
  '.....BBB........',
  '..BBBBBBBBBB....',
  'BBBBBBBBBWWBBB..',
  'BBBBBBBBBBBBBBB.',
  'BBBBBBWWWWWWWWB.',
  '....BBB.........',
  '....BB..........',
]
const TAIL_UP = ['....', 'B...', 'BBB.', '.BBB', '..BB', '...B', '....', '....']
const TAIL_DOWN = ['....', '....', '....', '...B', '..BB', '.BBB', 'BBB.', 'B...']

function pose(tail: readonly string[]): readonly string[] {
  return BODY.map((row, y) => tail[y]! + row)
}

/** Two halves of a tail kick. The still orca is the first pose. */
export const ORCA_POSES = [pose(TAIL_UP), pose(TAIL_DOWN)] as const
export const ORCA_WIDTH = ORCA_POSES[0][0]!.length
export const ORCA_ROWS = ORCA_POSES[0].length / 2

export interface OrcaCell {
  readonly glyph: string
  /** The cell's second half is a white patch. */
  readonly patch: boolean
}

/**
 * One pose as terminal cells. The glyph always draws the body, and a white
 * patch is only ever a background, so without colour patches become holes and
 * the orca still reads.
 */
export function orcaCells(pixels: readonly string[]): OrcaCell[][] {
  const rows: OrcaCell[][] = []
  for (let y = 0; y < pixels.length; y += 2) {
    rows.push(
      pixels[y]!.split('').map((top, x) => {
        const bottom = pixels[y + 1]![x]!
        const glyph = top === 'B' ? (bottom === 'B' ? '█' : '▀') : bottom === 'B' ? '▄' : ' '
        return { glyph, patch: top === 'W' || bottom === 'W' }
      }),
    )
  }
  return rows
}
