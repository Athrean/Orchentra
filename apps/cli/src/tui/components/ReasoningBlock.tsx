import React, { useEffect, useState } from 'react'
import { Box, Text } from 'ink'
import { MINI_LOGO_GLYPH } from '../../render/logo'
import { THEME } from '../theme'
import type { ReasoningRow } from '../types'
import { useColumns } from '../columns'
import { CollapsibleBlock } from './CollapsibleBlock'
import { verbForId } from './loading-verbs'
import { pickShimmer, useShimmer } from '../hooks/use-shimmer'

export interface ReasoningBlockProps {
  readonly width?: number
  readonly row: ReasoningRow
}

// Once the underlying stream has been quiet for this long, surface an
// elapsed counter so the user can see how long they have been waiting.
const IDLE_REVEAL_MS = 2000

export function ReasoningBlock(props: ReasoningBlockProps): React.ReactElement {
  const width = useColumns(props.width)
  const { row } = props
  const streaming = row.endedAt === null
  const verb = verbForId(row.id)

  // Drive a re-render every ~150ms while streaming so the shimmer palette
  // advances and the elapsed-on-idle counter updates.
  const tick = useShimmer({ active: streaming })

  // The clock and the last-delta stamp live in state so render stays pure.
  // Both stamps start at `row.startedAt`, so the first frame depends on props
  // alone; the effect then reads the wall clock and a row mounted with stale
  // text reports as idle.
  const [clock, setClock] = useState({ now: row.startedAt, text: row.text, textAt: row.startedAt })
  useEffect(() => {
    if (!streaming) return
    const now = Date.now()
    setClock((c) => ({ now, text: row.text, textAt: c.text === row.text ? c.textAt : now }))
  }, [streaming, row.text, tick])

  const now = row.endedAt ?? clock.now
  const elapsedMs = now - row.startedAt
  const elapsed = formatDuration(elapsedMs)
  // A delta the clock has not seen yet means the stream is not idle.
  const idleMs = streaming && clock.text === row.text ? now - clock.textAt : 0
  const showIdleElapsed = streaming && idleMs > IDLE_REVEAL_MS

  if (!row.expanded) {
    // Built during render so a theme switch recolors the shimmer.
    const SHIMMER_PALETTE = [THEME.brandDim, THEME.brand, THEME.headingAlt, THEME.brand, THEME.brandDim]
    const verbColor = streaming ? pickShimmer(SHIMMER_PALETTE, tick) : THEME.brand
    const verbText = streaming ? `${verb}…` : `${verb} for ${elapsed}`
    return (
      <Box paddingX={1} flexDirection="row">
        <Text color={THEME.brand}>{`${MINI_LOGO_GLYPH} `}</Text>
        <Text color={verbColor} dimColor italic>
          {verbText}
        </Text>
        {streaming && showIdleElapsed ? (
          <Text color={THEME.brand} dimColor italic>
            {` ${elapsed}`}
          </Text>
        ) : null}
        {!streaming ? (
          <Text dimColor>
            {'  '}
            {THEME.bullet} ctrl+r to expand
          </Text>
        ) : null}
      </Box>
    )
  }

  const lines = row.text.split('\n').map((l) => (l.length === 0 ? ' ' : l))
  return (
    <Box paddingX={1} flexDirection="column">
      <Box flexDirection="row">
        <Text color={THEME.brand}>{`${MINI_LOGO_GLYPH} `}</Text>
        <Text color={THEME.brand} bold italic>
          {`${verb} for ${elapsed}`}
        </Text>
        <Text dimColor>{`  ${THEME.bullet}  ctrl+r to collapse`}</Text>
      </Box>
      <Box marginLeft={2}>
        <CollapsibleBlock
          width={width - 4}
          lines={lines}
          expanded={true}
          collapsedTo={lines.length}
          collapseHint="(ctrl+r to collapse)"
          expandHint="(ctrl+r to expand)"
        />
      </Box>
    </Box>
  )
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, ms)}ms`
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return `${m}m${s % 60}s`
}
