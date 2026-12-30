import { createHash } from 'node:crypto'
import { normalizeFailureLog, redactSecrets } from '../memory/failure-signature'
import type { ToolCall } from './events'

export interface LoopDetectionConfig {
  /** Break the run when one call repeats this many times inside the window. 0 disables. */
  repeatThreshold?: number
  /** How many recent tool calls the detector remembers. */
  windowSize?: number
}

export const DEFAULT_REPEAT_THRESHOLD = 6
export const DEFAULT_WINDOW_SIZE = 16

/**
 * Coarse, secret-free label for a tool call, reported in events and spans.
 * Calls that differ only in counters, offsets, timestamps, or path prefixes
 * share a label, so it must not decide whether a run is looping.
 */
export function toolCallSignature(call: ToolCall): string {
  const input = normalizeFailureLog(redactSecrets(JSON.stringify(call.input) ?? 'null'))
  return createHash('sha256').update(`${call.name} ${input}`).digest('hex').slice(0, 16)
}

/** Top-level input fields that number a retry without changing what the call does. */
const RETRY_COUNTERS = new Set(['attempt', 'retry'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Exact identity of a tool call. Paths, line ranges, and SHAs all count: paging
 * a file or inspecting several commits is progress, not a loop. Only key order
 * and top-level retry counters are ignored. Unredacted, so never emit it.
 */
function toolCallKey(call: ToolCall): string {
  const input = isRecord(call.input)
    ? Object.fromEntries(Object.entries(call.input).filter(([key]) => !RETRY_COUNTERS.has(key)))
    : call.input
  const json = JSON.stringify(input, (_key, value: unknown) =>
    isRecord(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value,
  )
  return `${call.name} ${json}`
}

export interface LoopCheck {
  signature: string
  /** Occurrences of this exact call within the window, including this one. */
  count: number
  looping: boolean
}

/**
 * Sliding-window repeat detector over exact tool-call identities. The
 * window (rather than a run-total count) keeps legitimate re-runs spread
 * across a long run — `git status` between edits, re-reading a file after a
 * change — from accumulating into a false positive.
 */
export class LoopDetector {
  private readonly window: string[] = []
  private readonly threshold: number
  private readonly windowSize: number

  constructor(config?: LoopDetectionConfig) {
    this.threshold = config?.repeatThreshold ?? DEFAULT_REPEAT_THRESHOLD
    this.windowSize = config?.windowSize ?? DEFAULT_WINDOW_SIZE
  }

  get enabled(): boolean {
    return this.threshold > 0
  }

  record(call: ToolCall): LoopCheck {
    const signature = toolCallSignature(call)
    if (!this.enabled) return { signature, count: 0, looping: false }
    const key = toolCallKey(call)
    this.window.push(key)
    if (this.window.length > this.windowSize) this.window.shift()
    let count = 0
    for (const seen of this.window) {
      if (seen === key) count++
    }
    return { signature, count, looping: count >= this.threshold }
  }
}
