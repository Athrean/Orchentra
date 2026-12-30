export interface QuotaWindow {
  readonly remainingPercent: number
  readonly resetsAtMs?: number
  readonly expiresAtMs: number
}

export interface SubscriptionUsage {
  readonly fiveHour?: QuotaWindow
  readonly weekly?: QuotaWindow
}

function numeric(value: unknown): number {
  if (typeof value === 'number') return value
  return typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) ? Number(value) : NaN
}

// Both transport formats describe primary/secondary buckets. Their durations,
// not their positions, determine which status line field they belong to.
export function readCodexUsage(source: Headers | Record<string, unknown>, now = Date.now()): SubscriptionUsage {
  const result: { fiveHour?: QuotaWindow; weekly?: QuotaWindow } = {}
  for (const bucket of ['primary', 'secondary']) {
    const raw = source instanceof Headers ? null : source[bucket]
    const get = (key: string): unknown =>
      source instanceof Headers
        ? source.get(`x-codex-${bucket}-${key.replace(/_/g, '-')}`)
        : (raw as Record<string, unknown> | null)?.[key]
    const used = numeric(get('used_percent'))
    const minutes = numeric(get('window_minutes') ?? get('window_duration_mins'))
    if (!(used >= 0 && used <= 100) || (minutes !== 300 && minutes !== 10080)) continue
    const absolute = get('reset_at') ?? get('resets_at')
    const relative = get('reset_after_seconds')
    const resetsAtMs =
      absolute != null ? numeric(absolute) * 1000 : relative != null ? now + numeric(relative) * 1000 : undefined
    if (resetsAtMs !== undefined && !(resetsAtMs > now && resetsAtMs <= now + minutes * 60000)) continue
    // A reset is an upper bound, not a guarantee that a snapshot is fresh.
    const expiresAtMs = Math.min(now + 15 * 60000, resetsAtMs ?? Infinity)
    result[minutes === 300 ? 'fiveHour' : 'weekly'] = { remainingPercent: 100 - used, resetsAtMs, expiresAtMs }
  }
  return result
}
