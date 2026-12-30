/**
 * Glob match. `*` matches any run of characters (including spaces), `**` is
 * an alias for the same (kept for users who prefer the explicit deep-glob
 * spelling). Anchored on both ends.
 */
export function permissionMatcher(pattern: string): (value: string) => boolean {
  const normalized = pattern.replace(/\*\*/g, '*')
  const re = new RegExp('^' + normalized.split('*').map(escapeRegex).join('.*') + '$', 's')
  return (value) => re.test(value)
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
