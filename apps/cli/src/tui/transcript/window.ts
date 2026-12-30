import type { TranscriptRow } from '../types'

export const TOOL_ROW_DIM_AFTER_MS = 5_000
export const LIVE_HISTORY_ROWS = 32

// Only recent completed responses and collapsibles can hold the window open.
// Unfinished rows and dim timers are hard barriers even outside this window:
// Static must receive a contiguous prefix and can never amend a printed row.
export function transcriptWindow(
  rows: readonly TranscriptRow[],
  start: number,
  streamingRowId: string | null,
  now: number,
): { end: number; expires: number } {
  let expires = Infinity
  let end = rows.length
  let collapsible = false
  let response = false
  const recent = rows.length - LIVE_HISTORY_ROWS
  for (let i = rows.length - 1; i >= start; i--) {
    const row = rows[i]
    if (i >= recent && !response && row.kind === 'assistant') {
      end = i
      response = true
    }
    if (row.kind === 'user' || row.kind === 'tool_call') response = true
    if (row.id === streamingRowId || (row.kind === 'reasoning' && row.endedAt === null)) end = i
    if (row.kind === 'system' && row.pending) end = i
    if (row.kind === 'tool_call') {
      if (row.streaming) end = i
      else if (row.completedAt && !isOldTool(row, now)) {
        end = i
        expires = Math.min(expires, row.completedAt + TOOL_ROW_DIM_AFTER_MS + 1)
      }
    }
    if (i >= recent && !collapsible && (row.kind === 'tool_result' || row.kind === 'reasoning')) {
      end = i
      collapsible = true
    }
  }
  return { end, expires }
}

export function isOldTool(row: TranscriptRow, now: number): boolean {
  if (row.kind !== 'tool_call') return false
  if (row.streaming) return false
  if (!row.completedAt) return false
  return now - row.completedAt > TOOL_ROW_DIM_AFTER_MS
}
