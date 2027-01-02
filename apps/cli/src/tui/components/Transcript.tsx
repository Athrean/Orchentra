import React from 'react'
import { Box, Static } from 'ink'
import type { TranscriptRow } from '../types'
import { reducedMotion } from '../motion'
import { MIN_ORCA_WIDTH, BannerIntro, WelcomeBanner, type BannerOptions } from '../../render/banner'
import { useColumns } from '../columns'
import { PANEL_WIDTH } from './Factory'
import { THEME } from '../theme'
import { TranscriptRowView } from '../transcript/TranscriptRowView'
import { isOldTool, transcriptWindow } from '../transcript/window'

export { splitPreviewLines, summarizeToolArgs, TranscriptRowView } from '../transcript/TranscriptRowView'

export { TOOL_ROW_DIM_AFTER_MS } from '../transcript/window'

export interface TranscriptProps {
  readonly theme?: typeof THEME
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
  /** Play the banner's entrance before committing it. */
  readonly intro?: boolean
}

// Only commit a contiguous immutable prefix. Committing a later result before
// its call dims would shift Ink's Static cursor and duplicate the result.
export const Transcript = React.memo(function Transcript(props: TranscriptProps): React.ReactElement {
  const { rows, left, right, banner, generation } = props
  const cols = useColumns()
  const stacked = cols < 110
  const inset = !stacked && left ? PANEL_WIDTH : 0
  const width = cols - inset - (!stacked && right ? PANEL_WIDTH : 0)
  const now = Date.now()
  // Static prints once, so a moving banner has to stay live until it settles.
  // The first row ends the entrance early: nothing may be committed above it.
  const [introDone, endIntro] = React.useReducer(() => true, !props.intro || reducedMotion())
  const entering = !introDone && cols >= MIN_ORCA_WIDTH && rows.length === 0 && banner !== undefined
  const [, repaint] = React.useReducer((n) => n + 1, 0)
  const cursor = React.useRef({ generation, end: 0 })
  const start = generation === cursor.current.generation ? cursor.current.end : 0
  const { end, expires } = transcriptWindow(rows, start, props.streamingRowId, now)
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
    if (banner && !entering) items.unshift(null)
    return items
  }, [end, banner, generation, entering])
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
      {entering ? (
        <Box flexDirection="column" marginBottom={1}>
          <BannerIntro {...banner} onDone={endIntro} />
        </Box>
      ) : null}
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
                theme={props.theme ?? THEME}
                generation={generation}
              />
            </Box>
          ))}
        </Box>
        {!stacked && right}
      </Box>
    </>
  )
})
