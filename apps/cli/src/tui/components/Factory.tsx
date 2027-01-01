import React, { useEffect, useMemo, useState } from 'react'
import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { Box, Text } from 'ink'
import { estimatedCostUsd, formatUsd, type SessionTaskSummary } from '@orchentra/cli-core'
import { isWorkspaceTrusted } from '../../session-config'
import type { LiveCli } from '../../live-cli'
import { THEME } from '../theme'
import type { TuiState, TurnStatus } from '../types'
import { useNow } from '../use-now'
import type { ViewCommand } from './CommandPalette'

export const PANEL_WIDTH = 24

function useGit(cwd: string, enabled: boolean, worktrees: boolean): string | undefined {
  const [data, setData] = useState<string>()
  useEffect(() => {
    setData(undefined)
    if (!enabled || !isWorkspaceTrusted(cwd)) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const args = worktrees ? ['worktree', 'list', '--porcelain', '-z'] : ['status', '--porcelain', '-z', '--no-renames']
    function refresh(): void {
      execFile(
        'git',
        ['--no-optional-locks', ...args],
        { cwd, timeout: 3000, signal: controller.signal },
        (error, out) => {
          if (controller.signal.aborted) return
          setData(error ? undefined : out)
          if (!error) timer = setTimeout(refresh, worktrees ? 15000 : 3000)
        },
      )
    }
    refresh()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [cwd, enabled, worktrees])
  return data
}

function Section({ title, lines }: { title: string; lines: readonly string[] }): React.ReactElement {
  return (
    <Box flexDirection="column">
      <Text bold color={THEME.brand}>
        {title}
      </Text>
      {lines.slice(0, 3).map((line, i) => (
        <Text key={i} wrap="truncate-end">
          {Bun.stripANSI(line).replace(/[\r\n\t]/g, ' ')}
        </Text>
      ))}
      {lines.length > 3 && <Text dimColor>+{lines.length - 3} more</Text>}
    </Box>
  )
}

function Agents({
  tasks,
  swarm,
  workers,
}: {
  workers: string[]
  tasks: readonly SessionTaskSummary[]
  swarm: boolean
}): React.ReactElement {
  const active = tasks.filter((t) => t.status === 'running' || t.status === 'pending')
  const rows = swarm
    ? [...active, ...tasks.filter((t) => t.status !== 'running' && t.status !== 'pending').reverse()]
    : active
  return (
    <Section
      title={`${swarm ? 'Swarm' : 'Agents'} · ${active.length + workers.length}`}
      lines={[...workers.map((w) => `running ${w}`), ...rows.map((t) => `${t.status} ${t.prompt || t.id}`)]}
    />
  )
}

function Rate({ turn }: { turn: TurnStatus }): React.ReactElement {
  const now = useNow(1000)
  const seconds = Math.max(1, (now - (turn.startedAt ?? now)) / 1000)
  return <Text>{(turn.tokens.outputTokens / seconds).toFixed(1)} tok/s</Text>
}

export function useFactory(
  cli: LiveCli,
  state: TuiState,
  cwd: string,
  cols: number,
  workers?: Record<string, string[]>,
  showCost = false,
): {
  session: string
  stats: ReturnType<NonNullable<LiveCli['getContextStats']>> | undefined
  tasks: ReturnType<NonNullable<LiveCli['listTaskSummaries']>>
  toggle: (command: ViewCommand) => void
  swarm: React.ReactElement | null
  left: React.ReactElement | null
  right: React.ReactElement | null
} {
  const [view, setView] = useState({ zen: undefined as boolean | undefined, left: true, right: true, swarm: false })
  const zen = view.zen ?? cols < 110
  const left = !zen && view.left
  const right = !zen && view.right
  function toggle(command: ViewCommand): void {
    if (command === 'zen') setView({ ...view, zen: !zen })
    else if (command === 'swarm') setView({ ...view, swarm: !view.swarm })
    else setView({ ...view, zen: false, [command]: zen || !view[command] })
  }
  const ready = state.activeFlow?.kind !== 'trust-gate'
  const trees = useGit(cwd, left && ready, true)
  const files = useGit(cwd, right && ready, false)
  const worktreeLines = useMemo(
    () => [
      `› ${basename(cwd)}`,
      ...(trees
        ?.split('\0')
        .filter((s) => s.startsWith('worktree ') && s.slice(9) !== cwd)
        .map((s) => basename(s.slice(9))) ?? []),
    ],
    [trees, cwd],
  )
  const fileLines = useMemo(() => (files ? files.split('\0').slice(0, -1) : [files === '' ? 'Clean' : '—']), [files])
  const session = cli.getSessionId()
  const stats = useMemo(
    () => cli.getContextStats?.(),
    [cli, session, state.model, state.turn.state, state.turn.tokens, state.screenGeneration, state.transcript.length],
  )
  const [tick, refresh] = useState(0)
  const tasks = useMemo(
    () => cli.listTaskSummaries?.() ?? [],
    [cli, session, tick, state.turn.state, state.transcript.length],
  )
  const running = tasks.some((t) => t.status === 'running' || t.status === 'pending')
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => refresh((n) => n + 1), 1000)
    return () => clearInterval(timer)
  }, [running])
  const plan = useMemo(() => {
    if (!right) return []
    for (let i = state.transcript.length - 1; i >= 0; i--) {
      const row = state.transcript[i]
      if (row.kind === 'tool_result' && row.name === 'todo_write' && !row.isError) return row.preview.split('\n')
    }
    return [cli.getGoal?.()?.objective ?? 'No active plan']
  }, [right, cli, state.transcript.length, state.turn.state])
  const percent = stats?.contextWindowTokens ? Math.round((100 * stats.estimatedTokens) / stats.contextWindowTokens) : 0
  const cost = useMemo(
    () => (right && showCost ? estimatedCostUsd(state.turn.tokens, state.model) : undefined),
    [right, showCost, state.turn.tokens, state.model],
  )
  const agents = useMemo(
    () => <Agents tasks={tasks} swarm={view.swarm} workers={Object.values(workers ?? {}).flat()} />,
    [tasks, view.swarm, workers, THEME],
  )
  // Transcript puts both slots in one row above the live text below 110 columns.
  const compact = cols < 2 * PANEL_WIDTH
  const stack = left && right && compact
  const width = compact ? cols : PANEL_WIDTH
  const paddingX = width > 2 ? 1 : 0
  const innerWidth = width - 2 * paddingX
  const label = `ctx ${percent}%`
  const barWidth = Math.max(0, Math.min(10, innerWidth - label.length - 1))
  const filled = Math.min(barWidth, Math.max(0, Math.round((percent * barWidth) / 100)))
  const sessions = left ? (
    <Box width={width} flexDirection="column" paddingX={paddingX}>
      <Section title="Session" lines={[session]} />
      <Section title="Worktrees" lines={worktreeLines} />
      {agents}
    </Box>
  ) : null
  const activity = right ? (
    <Box width={width} flexDirection="column" paddingX={paddingX}>
      <Section title="Modified" lines={fileLines} />
      <Section title="Plan" lines={plan} />
      <Text color={THEME.brand} wrap="truncate-end">
        {'━'.repeat(filled)}
        <Text dimColor>{'─'.repeat(barWidth - filled)}</Text>
        {barWidth > 0 ? ' ' : ''}
        {label.length <= innerWidth ? label : `${percent}%`}
      </Text>
      {state.turn.startedAt !== null && <Rate turn={state.turn} />}
      {cost !== undefined && <Text>Cost {formatUsd(cost)}</Text>}
    </Box>
  ) : null
  return {
    session,
    stats,
    tasks,
    toggle,
    swarm: !left && view.swarm ? agents : null,
    left: stack ? (
      <Box flexDirection="column">
        {sessions}
        <Text dimColor>{'─'.repeat(width)}</Text>
        {activity}
      </Box>
    ) : (
      sessions
    ),
    right: stack ? null : activity,
  }
}
