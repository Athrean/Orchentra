import React, { memo } from 'react'
import { Box, Text } from 'ink'
import { formatUsd, pricingForModel, type UsageTotals } from '@orchentra/cli-core'
import { isIdeTerminal } from '../../render/banner'
import type { TranscriptRow } from '../types'
import { THEME } from '../theme'
import { THEMES, type Theme } from '../theme-registry'
import { FIGURES } from '../figures'
import { completionVerbForId } from '../components/loading-verbs'
import { CardSections } from '../components/CardSections'
import { CollapsibleBlock } from '../components/CollapsibleBlock'
import { classifyDiffLine, DiffView, looksLikeDiff } from '../components/DiffView'
import { MarkdownView } from '../components/MarkdownView'
import { ReasoningBlock } from '../components/ReasoningBlock'
import { previewToolResult } from '../components/tool-preview'

import { useColumns } from '../columns'

interface RowProps {
  readonly width?: number
  readonly row: TranscriptRow
  readonly streaming?: boolean
  /**
   * When true, the row renders in `mutedText` color regardless of its
   * normal palette. Used for completed tool-call rows older than
   * `TOOL_ROW_DIM_AFTER_MS` so the user's eye is drawn to the most
   * recent active call.
   */
  readonly dim?: boolean
  // Never read: `THEME` and the terminal width are globals sampled at render,
  // so these exist to invalidate the memo after `/theme` or a resize.
  readonly theme?: Theme
  readonly generation?: React.Key
}

export const TranscriptRowView = memo(function TranscriptRowView(props: RowProps): React.ReactElement {
  const { row, dim } = props
  const width = useColumns(props.width)
  switch (row.kind) {
    case 'user':
      return (
        <Box width={width} paddingX={1} flexDirection="row">
          <Text color={THEME.brand} bold>
            {`${THEME === THEMES.dark && isIdeTerminal() ? '>' : THEME.prompt} `}
          </Text>
          <Box width={width - 4}>
            <Text>{row.text}</Text>
          </Box>
        </Box>
      )
    case 'assistant':
      return (
        <Box width={width} paddingX={1} flexDirection="row">
          <Text color={THEME.brand} bold>
            {`${THEME.dot} `}
          </Text>
          <Box flexDirection="column" width={width - 4}>
            <MarkdownView width={width - 4} text={row.text} streaming={props.streaming} />
          </Box>
        </Box>
      )
    case 'tool_call': {
      const marker = THEME === THEMES.dark && row.completedAt !== undefined ? FIGURES.toolCall : THEME.dot
      return (
        <Box width={width} paddingX={1} flexDirection="row">
          <Text color={dim ? THEME.muted : THEME.brand} bold={!dim}>
            {`${marker} `}
          </Text>
          <Box width={width - 4}>
            <Text>
              <Text color={dim ? THEME.muted : undefined} bold>
                {row.name}
              </Text>
              <Text dimColor>{`(${summarizeToolArgs(row.input)}${row.streaming ? '…' : ''})`}</Text>
            </Text>
          </Box>
        </Box>
      )
    }
    case 'tool_result': {
      if (!row.isError && looksLikeDiff(row.preview)) {
        return (
          <Box width={width} paddingX={1} flexDirection="column">
            <Box flexDirection="row">
              <Text color={THEME.muted}>{'  ⎿  '}</Text>
              <Text dimColor>{diffSummary(row.preview)}</Text>
            </Box>
            <Box marginLeft={5}>
              <DiffView width={width - 7} text={row.preview} maxLines={row.expanded ? 1000 : 40} />
            </Box>
          </Box>
        )
      }
      const collapsedView = previewToolResult(row.preview, { maxLines: 3, maxChars: 240 })
      const result = row.expanded
        ? previewToolResult(row.preview, { maxLines: 3, maxChars: 240, full: true })
        : collapsedView
      const hiddenWhenCollapsed = collapsedView.truncated ? Math.max(1, collapsedView.hiddenLines) : 0
      return (
        <Box width={width} paddingX={1}>
          <CollapsibleBlock
            width={width - 2}
            error={row.isError}
            lines={result.lines}
            expanded={row.expanded}
            collapsedTo={result.lines.length}
            summaryHidden={hiddenWhenCollapsed}
          />
        </Box>
      )
    }
    case 'system':
      return (
        <Box width={width} paddingX={1}>
          <Text color={row.tone === 'warn' ? THEME.warn : THEME.accent} dimColor>
            {row.text}
          </Text>
        </Box>
      )
    case 'error': {
      const hint = errorHint(row.message)
      return (
        <Box width={width} paddingX={1} flexDirection="column">
          <Text>
            <Text bold color={THEME.danger}>
              {THEME.cross} Error:{' '}
            </Text>
            {row.message}
          </Text>
          {hint && <Text dimColor>{hint}</Text>}
        </Box>
      )
    }
    case 'compacted':
      return (
        <Box width={width} paddingX={1}>
          <Text dimColor>
            Context compacted: {row.dropped} messages dropped, ~{row.saved} tokens saved
          </Text>
        </Box>
      )
    case 'reasoning':
      return <ReasoningBlock width={width} row={row} />
    case 'stream':
      return (
        <Box width={width} paddingX={1} flexDirection="column">
          {row.label ? (
            <Text color={THEME.brand} bold>
              {row.label}
            </Text>
          ) : null}
          <Text>{row.text}</Text>
        </Box>
      )
    case 'card':
      return (
        <Box width={width} paddingX={1} flexDirection="column">
          {row.title ? (
            <Text bold color={THEME.brand}>
              {row.title}
              {row.subtitle ? <Text dimColor>{`  ${row.subtitle}`}</Text> : null}
            </Text>
          ) : null}
          {row.title ? <Box height={1} /> : null}
          <CardSections sections={row.sections} />
        </Box>
      )
    case 'done':
      return (
        <Box width={width} paddingX={1} flexDirection="row">
          <Text color={THEME.brand} bold>
            {THEME.check}
          </Text>
          <Text color={THEME.brand}> {completionVerbForId(row.id)}</Text>
          <Text dimColor>
            {' '}
            ({row.steps} step{row.steps === 1 ? '' : 's'}) · {row.usage.inputTokens}↓ {row.usage.outputTokens}↑
            {renderCost(row.usage, row.model)}
          </Text>
        </Box>
      )
  }
})

function diffSummary(preview: string): string {
  let added = 0
  let removed = 0
  for (const line of preview.split('\n')) {
    const { kind } = classifyDiffLine(line)
    if (kind === 'add') added++
    if (kind === 'del') removed++
  }
  return `diff (+${added}, -${removed})`
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return text.slice(0, max) + '…'
}

export function summarizeToolArgs(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>
      const pairs: string[] = []
      for (const [k, v] of Object.entries(obj)) {
        const sv = typeof v === 'string' ? v : JSON.stringify(v)
        const short = sv.length > 40 ? sv.slice(0, 39) + '…' : sv
        pairs.push(`${k}=${short}`)
      }
      const joined = pairs.join(', ')
      return joined.length > 100 ? joined.slice(0, 99) + '…' : joined
    } catch {
      // fall through to raw truncation
    }
  }
  return truncate(trimmed, 100)
}

export function splitPreviewLines(text: string, maxLines: number): string[] {
  const all = text.split('\n').map((l) => l.replace(/\s+$/, ''))
  while (all.length > 0 && all[all.length - 1] === '') all.pop()
  if (all.length <= maxLines) return all.length === 0 ? [''] : all
  const head = all.slice(0, maxLines)
  head.push(`…(${all.length - maxLines} more line${all.length - maxLines === 1 ? '' : 's'})`)
  return head
}

function renderCost(usage: UsageTotals, model: string): string {
  const pricing = pricingForModel(model)
  if (!pricing) return ''
  const inputCost = (usage.inputTokens / 1_000_000) * pricing.inputCostPerMillion
  const outputCost = (usage.outputTokens / 1_000_000) * pricing.outputCostPerMillion
  return `  ·  ${formatUsd(inputCost + outputCost)}`
}

function errorHint(message: string): string | undefined {
  if (/\/(?:login|model|compact|status)\b|orchentra login/i.test(message)) return
  if (/sign-in was rejected|authentication failed|invalid api key/i.test(message))
    return 'Use /login to reconnect the provider.'
  if (/context (?:window|length).*(?:exceeded|too long)|too many input tokens/i.test(message))
    return 'Use /compact to shorten this session.'
  if (/rate limit|too many requests/i.test(message)) return 'Check /status for usage or /model to switch.'
}
