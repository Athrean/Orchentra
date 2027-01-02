import type { SubscriptionUsage, QuotaWindow } from '@orchentra/cli-api'
import { basename } from 'node:path'
import React from 'react'
import { Box, Text } from 'ink'
import type { EffortTier, PermissionMode, SessionTaskSummary, TerseMode, UsageTotals } from '@orchentra/cli-core'
import { formatUsd, pricingForModel } from '@orchentra/cli-core'
import { CLI_VERSION } from '../../version'
import { DEFAULT_STATUSLINE_CONFIG, type StatuslineConfig, type StatuslineFieldId } from '../../statusline'
import { humanizeModelId } from '../../model-catalog'
import { THEME } from '../theme'
import { FIGURES } from '../figures'
import type { TurnStatus } from '../types'
import { spinnerFrameAt, SPINNER_TICK_MS, type Activity } from '../activity'
import { ShimmerText } from '../components/ShimmerText'
import { useColumns } from '../columns'
import { reducedMotion } from '../motion'
import { useNow } from '../use-now'

export interface FooterContextStats {
  readonly estimatedTokens?: number
  readonly contextWindowTokens?: number
  readonly compactThresholdRatio?: number
}

export interface FooterProps {
  readonly model: string
  readonly mode: PermissionMode
  readonly terseMode: TerseMode
  readonly effort?: EffortTier
  readonly cwd: string
  readonly branch?: string
  readonly sessionId?: string
  readonly turn: TurnStatus
  /** What the agent is doing; omitted means thinking. */
  readonly activity?: Activity
  readonly exitHintActive: boolean
  /** Which exit key armed the hint, so the message names the right key. */
  readonly exitHintKey?: 'ctrl+c' | 'ctrl+d'
  readonly subscription?: SubscriptionUsage
  readonly contextStats?: FooterContextStats
  readonly tasks?: readonly SessionTaskSummary[]
  readonly statusline?: StatuslineConfig
}

export function Footer(props: FooterProps): React.ReactElement {
  // While a turn is running, the only thing the footer needs to say is what
  // the agent is doing — the rest is noise. When idle, show a single compact
  // status line: model, cwd, branch, context, mode, terse, and quota.
  if (props.turn.state !== 'idle') return <RunningStatus turn={props.turn} activity={props.activity} />

  return <IdleFooter {...props} />
}

/** A single bounded confirmation in the existing status cell. */
function StatusMark({ succeeded }: { succeeded?: boolean }): React.ReactElement {
  const [visible, setVisible] = React.useState(Boolean(succeeded))
  React.useEffect(() => {
    if (!visible || reducedMotion()) return
    const timer = setTimeout(() => setVisible(false), 1400)
    return () => clearTimeout(timer)
  }, [visible])
  return <>{visible ? THEME.check : THEME.dot}</>
}

function IdleFooter(props: FooterProps): React.ReactElement {
  const [, refresh] = React.useReducer((n: number) => n + 1, 0)
  const now = Date.now()
  const expiry = Math.min(
    ...Object.values(props.subscription ?? {})
      .map((w) => w?.expiresAtMs)
      .filter((t) => t > now),
  )
  React.useEffect(() => {
    if (!Number.isFinite(expiry)) return
    const timer = setTimeout(refresh, Math.max(0, expiry - Date.now()))
    return () => clearTimeout(timer)
  }, [expiry])
  const statusline = props.statusline ?? DEFAULT_STATUSLINE_CONFIG
  // Older saved configurations included cost by default. Replace that slot
  // only when the user hasn't already selected individual quota fields.
  const fields =
    props.subscription && !statusline.fields.some((id) => id === 'five-hour-limit' || id === 'weekly-limit')
      ? statusline.fields.flatMap<StatuslineFieldId>((id) =>
          id === 'session-cost' ? ['five-hour-limit', 'weekly-limit'] : [id],
        )
      : statusline.fields
  const entries = fields.flatMap((field) => {
    const value = renderStatuslineField(field, props, now)
    if (!value) return []
    return [typeof value === 'string' ? { field, text: value, bar: '' } : { field, ...value }]
  })
  // Ink's stdout is the terminal in production; process.stdout additionally
  // covers launchers that size the process rather than Ink's stdout.
  const inkColumns = useColumns()
  const processColumns = process.stdout?.columns
  const width = Math.max(1, Math.min(inkColumns, processColumns && processColumns > 0 ? processColumns : inkColumns))
  // paddingX (2) + dot (1) + two spaces before the first segment.
  const textWidth = Math.max(1, width - 5)
  const separator = ` ${THEME.separator} `
  // Bars are optional: never split or compact the status line to make room for them.
  const withBars = entries.map(({ text, bar }) => text + bar).join(separator)
  const fullText = displayWidth(withBars) <= textWidth ? withBars : entries.map(({ text }) => text).join(separator)
  const quotaTexts = entries.filter((entry) => isQuotaField(entry.field)).map((entry) => entry.text)
  const primaryText = entries
    .filter((entry) => !isQuotaField(entry.field))
    .map((entry) => entry.text)
    .join(separator)
  const quotaText = quotaTexts.length > 0 ? compactQuotaLine(quotaTexts, textWidth, separator) : ''
  // On a narrow terminal keep the percentages (and their resets) readable on
  // their own line instead of letting truncate-end clip the end of the line.
  const showQuotaSecondLine = quotaText.length > 0 && primaryText.length > 0 && displayWidth(fullText) > textWidth
  // If the ordered fields overflow, never clip a leading quota percentage.
  const lineText =
    displayWidth(fullText) <= textWidth ? fullText : truncateToDisplayWidth(primaryText || quotaText, textWidth)

  return (
    <Box flexDirection="column" paddingX={1}>
      {showQuotaSecondLine ? (
        <>
          <Box>
            <Text color={statusline.useThemeColors ? THEME.brand : THEME.muted} bold>
              <StatusMark succeeded={props.turn.succeeded} />
            </Text>
            <Text dimColor wrap="truncate-end">{`  ${truncateToDisplayWidth(primaryText, textWidth)}`}</Text>
          </Box>
          <Text dimColor wrap="truncate-end">{`   ${quotaText}`}</Text>
        </>
      ) : (
        <Box>
          <Text color={statusline.useThemeColors ? THEME.brand : THEME.muted} bold>
            <StatusMark succeeded={props.turn.succeeded} />
          </Text>
          <Text dimColor wrap="truncate-end">{`  ${lineText}`}</Text>
        </Box>
      )}
      {props.exitHintActive ? (
        <Text color={THEME.warn}>{`press ${props.exitHintKey === 'ctrl+d' ? 'Ctrl+D' : 'Ctrl+C'} again to exit`}</Text>
      ) : null}
    </Box>
  )
}

function renderStatuslineField(
  field: StatuslineFieldId,
  props: FooterProps,
  now: number,
): string | QuotaDisplay | null {
  const usage = props.turn.tokens
  const context = renderContext(props.contextStats)
  const totalTokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
  const modelLabel = humanizeModelId(props.model)
  switch (field) {
    case 'model-with-reasoning':
      return props.effort ? `${modelLabel} · ${props.effort}` : modelLabel
    case 'current-dir':
    case 'project-name':
      return formatCwd(props.cwd)
    case 'permissions':
    case 'approval-mode':
      return props.mode === 'workspace-write' ? null : formatMode(props.mode)
    case 'terse-mode':
      return props.terseMode === 'off' ? null : `terse:${props.terseMode}`
    case 'active-tasks':
      return renderActiveTasks(props.tasks)
    case 'session-cost':
      return props.subscription ? null : renderCost(usage, props.model)
    case 'five-hour-limit':
      return props.subscription ? renderQuota('5h', props.subscription.fiveHour, now) : null
    case 'weekly-limit':
      return props.subscription ? renderQuota('week', props.subscription.weekly, now) : null
    case 'model':
      return modelLabel
    case 'reasoning':
      return props.effort ? `effort:${props.effort}` : null
    case 'git-branch':
      return props.branch ? `git:(${props.branch})` : null
    case 'run-state':
      return 'ready'
    case 'context-used':
      return context?.text ?? null
    case 'context-remaining':
      return renderContextRemaining(props.contextStats)
    case 'codex-version':
      return `orchentra ${CLI_VERSION}`
    case 'context-window-size':
      return props.contextStats?.contextWindowTokens
        ? `${formatNumber(props.contextStats.contextWindowTokens)} ctx`
        : null
    case 'used-tokens':
      return totalTokens > 0 ? `${formatNumber(totalTokens)} tokens` : null
    case 'total-input-tokens':
      return usage.inputTokens > 0 ? `${formatNumber(usage.inputTokens)} in` : null
    case 'total-output-tokens':
      return usage.outputTokens > 0 ? `${formatNumber(usage.outputTokens)} out` : null
    case 'thread-id':
      return props.sessionId ? `session:${props.sessionId.slice(0, 8)}` : null
    default:
      // Fields marked `supported: false` in statusline.ts render nothing.
      return null
  }
}

function renderActiveTasks(tasks: readonly SessionTaskSummary[] | undefined): string | null {
  const activeTasks = tasks?.filter((t) => t.status === 'running' || t.status === 'pending').length ?? 0
  if (activeTasks === 0) return null
  return `${FIGURES.gear} ${activeTasks} ${activeTasks === 1 ? 'task' : 'tasks'}`
}

interface QuotaDisplay {
  text: string
  bar: string
}

function renderQuota(label: string, window: QuotaWindow | undefined, now: number): QuotaDisplay {
  if (
    !window ||
    !Number.isFinite(window.expiresAtMs) ||
    window.expiresAtMs <= now ||
    !Number.isFinite(window.remainingPercent) ||
    window.remainingPercent < 0 ||
    window.remainingPercent > 100
  ) {
    return { text: `${label} unknown`, bar: '' }
  }
  const filled = Math.round(window.remainingPercent / 20)
  const reset = window.resetsAtMs
    ? new Date(window.resetsAtMs).toLocaleString('en-GB', {
        weekday: label === 'week' ? 'short' : undefined,
        hour: '2-digit',
        minute: '2-digit',
      })
    : null
  return {
    text: `${label} ${Math.round(window.remainingPercent)}% left${reset ? ` ↻ ${reset}` : ''}`,
    bar: ` ${'█'.repeat(filled)}${'░'.repeat(5 - filled)}`,
  }
}

function renderCost(usage: UsageTotals, model: string): string | null {
  if (usage.inputTokens === 0 && usage.outputTokens === 0) return null
  const parts = [`${FIGURES.arrowDown}${usage.inputTokens} ${FIGURES.arrowUp}${usage.outputTokens}`]
  const pricing = pricingForModel(model)
  if (pricing) {
    const inputCost = (usage.inputTokens / 1_000_000) * pricing.inputCostPerMillion
    const outputCost = (usage.outputTokens / 1_000_000) * pricing.outputCostPerMillion
    parts.push(formatUsd(inputCost + outputCost))
  }
  return parts.join(`  ${THEME.bullet}  `)
}

/** Owns the 10 Hz clock, so only this line re-renders while a turn runs. */
function RunningStatus({
  turn,
  activity,
}: {
  readonly turn: TurnStatus
  readonly activity?: Activity
}): React.ReactElement {
  const quiet = reducedMotion()
  const now = useNow(quiet ? 1000 : SPINNER_TICK_MS)
  const elapsedMs = Math.max(0, now - (turn.startedAt ?? now))
  const frame = quiet ? 0 : Math.floor(elapsedMs / SPINNER_TICK_MS)
  const cancelling = turn.state === 'cancelling'
  const { inputTokens, outputTokens } = turn.tokens
  return (
    <Box paddingX={1}>
      <Text wrap="truncate-end">
        <Text color={cancelling ? THEME.warn : THEME.brand} bold>
          {`${cancelling ? THEME.cross.padEnd(4) : spinnerFrameAt(activity?.spinner ?? 'thinking', frame)}  `}
        </Text>
        {cancelling ? (
          <Text color={THEME.warn}>cancelling…</Text>
        ) : (
          <ShimmerText text={`${activity?.label ?? turn.verb ?? 'Thinking'}…`} frame={frame} bold />
        )}
        <Text dimColor>{`  ${formatElapsed(elapsedMs)}`}</Text>
        {!cancelling && (
          <Text dimColor>
            {inputTokens > 0 ? `  ${FIGURES.arrowDown}${inputTokens}` : null}
            {outputTokens > 0 ? ` ${FIGURES.arrowUp}${outputTokens}` : null}
            {'  (esc to interrupt)'}
          </Text>
        )}
      </Text>
    </Box>
  )
}

function formatElapsed(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return `${m}m${s % 60}s`
}

function renderContext(stats: FooterContextStats | undefined): { text: string; color: string } | null {
  const window = stats?.contextWindowTokens
  const estimated = stats?.estimatedTokens
  if (!window || window <= 0 || estimated === undefined || estimated < 0) return null

  const used = Math.min(999, Math.max(0, Math.round((estimated / window) * 100)))
  const compactAt = Math.round((stats?.compactThresholdRatio ?? 0.8) * 100)
  const color = used >= 90 ? THEME.danger : used >= compactAt ? THEME.warn : THEME.brandDim
  return { text: `ctx ${used}%`, color }
}

function renderContextRemaining(stats: FooterContextStats | undefined): string | null {
  const window = stats?.contextWindowTokens
  const estimated = stats?.estimatedTokens
  if (!window || window <= 0 || estimated === undefined || estimated < 0) return null
  const remaining = Math.max(0, Math.round(((window - estimated) / window) * 100))
  return `ctx ${remaining}% left`
}

const NUMBER_FORMAT = new Intl.NumberFormat('en-US')

function formatNumber(value: number): string {
  return NUMBER_FORMAT.format(Math.max(0, Math.round(value)))
}

function formatCwd(cwd: string): string {
  const trimmed = cwd.replace(/[/\\]+$/, '')
  const leaf = basename(trimmed)
  return leaf || cwd
}

function formatMode(mode: PermissionMode): string {
  switch (mode) {
    case 'allow':
      return 'allow ⚠ skip permissions'
    case 'danger-full-access':
      return 'danger-full-access ⚠'
    default:
      return mode
  }
}

function isQuotaField(field: StatuslineFieldId): boolean {
  return field === 'five-hour-limit' || field === 'weekly-limit'
}

/** Full quota text when it fits, then without "left", then as many whole bare percentages as fit. */
function compactQuotaLine(texts: readonly string[], maxWidth: number, separator: string): string {
  const full = texts.join(separator)
  if (displayWidth(full) <= maxWidth) return full
  const compact = texts.map((text) => text.replace(' left', '')).join(separator)
  if (displayWidth(compact) <= maxWidth) return compact
  const minimal = texts.map((text) => {
    const percent = text.match(/^.+?%/)
    return percent ? percent[0] : text
  })
  // Drop trailing segments rather than cut a number short; nothing beats a wrong percentage.
  while (minimal.length > 0 && displayWidth(minimal.join(separator)) > maxWidth) minimal.pop()
  return minimal.join(separator)
}

function displayWidth(text: string): number {
  return Bun.stringWidth(text)
}

function truncateToDisplayWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0 || displayWidth(text) <= maxWidth) return maxWidth <= 0 ? '' : text
  let used = 0
  let out = ''
  for (const char of text) {
    const charWidth = Bun.stringWidth(char)
    if (used + charWidth > maxWidth) break
    used += charWidth
    out += char
  }
  return out
}
