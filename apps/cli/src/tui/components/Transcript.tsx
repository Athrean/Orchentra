import React from 'react'
import { Box, Static } from 'ink'
import type { TranscriptRow } from '../types'
import { WelcomeBanner, type BannerOptions } from '../../render/banner'
import { useColumns } from '../columns'
import { PANEL_WIDTH } from './Factory'
import { THEME } from '../theme'
import { TranscriptRowView } from '../transcript/TranscriptRowView'

export { splitPreviewLines, summarizeToolArgs, TranscriptRowView } from '../transcript/TranscriptRowView'

export const TOOL_ROW_DIM_AFTER_MS = 5_000

export interface TranscriptProps {
  readonly left?: React.ReactNode
  readonly right?: React.ReactNode
  readonly rows: readonly TranscriptRow[]
  readonly generation: React.Key
  /** The currently-streaming row, if any. Pulled out of `rows` because Static
   * commits each row exactly once — we render the live one separately until
   * it stops streaming. */
  readonly streamingRowId: string | null
  /**
   * Welcome banner props. Rendered as the first static-committed item so it
   * lands above the transcript in scrollback. Ink commits a Static item
   * exactly once, so the banner does not flicker on subsequent renders.
   */
  readonly banner?: BannerOptions
}

// Only commit a contiguous immutable prefix. Committing a later result before
// its call dims would shift Ink's Static cursor and duplicate the result.
export function Transcript(props: TranscriptProps): React.ReactElement {
  const { rows, left, right, banner, generation } = props
  const cols = useColumns()
  const stacked = cols < 110
  const inset = !stacked && left ? PANEL_WIDTH : 0
  const width = cols - inset - (!stacked && right ? PANEL_WIDTH : 0)
  const now = Date.now()
  const [, repaint] = React.useReducer((n) => n + 1, 0)
  let expires = Infinity
  let end = rows.length
  let collapsible = false
  let response = false
  const cursor = React.useRef({ generation, end: 0 })
  const start = generation === cursor.current.generation ? cursor.current.end : 0
  for (let i = rows.length - 1; i >= start; i--) {
    const row = rows[i]
    if (!response && row.kind === 'assistant') {
      end = i
      response = true
    }
    if (row.kind === 'user' || row.kind === 'tool_call') response = true
    if (row.id === props.streamingRowId || (row.kind === 'reasoning' && row.endedAt === null)) end = i
    if (row.kind === 'tool_call') {
      if (row.streaming) end = i
      else if (row.completedAt && !isOldTool(row, now)) {
        end = i
        expires = Math.min(expires, row.completedAt + TOOL_ROW_DIM_AFTER_MS + 1)
      }
    }
    if (!collapsible && (row.kind === 'tool_result' || row.kind === 'reasoning')) {
      end = i
      collapsible = true
    }
  }
  React.useLayoutEffect(() => {
    cursor.current = { generation, end }
  }, [generation, end])
  React.useEffect(() => {
    if (!Number.isFinite(expires)) return
    const timer = setTimeout(repaint, Math.max(1, expires - Date.now()))
    return () => clearTimeout(timer)
  }, [expires])
  const committed = React.useMemo(() => {
    const items: (TranscriptRow | null)[] = rows.slice(0, end)
    if (banner) items.unshift(null)
    return items
  }, [end, banner, generation])
  return (
    <>
      <Static key={generation} items={committed}>
        {(row) =>
          row === null && banner ? (
            <Box key="banner" flexDirection="column">
              <WelcomeBanner {...banner} />
              <Box height={1} />
            </Box>
          ) : (
            row && (
              <Box key={row.id} marginLeft={inset} flexDirection="column" marginBottom={1}>
                <TranscriptRowView row={row} width={width} dim={isOldTool(row, now)} />
              </Box>
            )
          )
        }
      </Static>
      <Box flexDirection={stacked ? 'column' : 'row'}>
        {stacked
          ? (left || right) && (
              <Box>
                {left}
                {right}
              </Box>
            )
          : left}
        <Box width={width} flexDirection="column">
          {rows.slice(end).map((row) => (
            <Box key={row.id} flexDirection="column" marginBottom={1}>
              <TranscriptRowView
                row={row}
                width={width}
                streaming={row.id === props.streamingRowId}
                dim={isOldTool(row, now)}
                theme={THEME}
                generation={generation}
              />
            </Box>
          ))}
        </Box>
        {!stacked && right}
      </Box>
    </>
  )
}

function isOldTool(row: TranscriptRow, now: number): boolean {
  if (row.kind !== 'tool_call') return false
  if (row.streaming) return false
  if (!row.completedAt) return false
  return now - row.completedAt > TOOL_ROW_DIM_AFTER_MS
}
