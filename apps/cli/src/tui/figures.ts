/**
 * Structural glyphs used across the TUI, centralized so components stop
 * hardcoding them. Theme-attached glyphs (prompt, arrows, check, cross, dot,
 * separator, rule) live on the `Theme` because a palette may restyle them;
 * these are layout/status marks that stay constant across palettes.
 */
export const FIGURES = {
  toolCall: '⏺',
  tree: '⎿',
  thought: '✦',
  gear: '⚙',
  warn: '⚠',
  search: '⌕',
  undo: '↩',
  arrowUp: '↑',
  arrowDown: '↓',
} as const

/** Braille spinner frames, shared by every theme and every inline spinner. */
export const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const
