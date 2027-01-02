import { describe, expect, test } from 'bun:test'
import React from 'react'
import { EventEmitter } from 'node:events'
import { render as inkRender } from 'ink'
import { render } from 'ink-testing-library'
import type { SessionTaskSummary } from '@orchentra/cli-core'
import { Footer } from '../src/tui/status/Footer'
import type { TurnStatus } from '../src/tui/types'

function makeTask(status: SessionTaskSummary['status']): SessionTaskSummary {
  return { id: status, status, createdAt: '2026-07-06T00:00:00.000Z' }
}

const IDLE: TurnStatus = {
  state: 'idle',
  tokens: { inputTokens: 0, outputTokens: 0 },
}

function makeRunning(over: Partial<Extract<TurnStatus, { state: 'running' }>> = {}): TurnStatus {
  return {
    state: 'running',
    startedAt: Date.now() - 39_000,
    verb: 'Crystallising',
    tokens: { inputTokens: 1234, outputTokens: 754 },
    ...over,
  }
}

function strip(frame: string): string {
  const [first, ...rest] = frame.split('\x1b')
  return first + rest.map((part) => part.replace(/^\[[0-9;]*m/, '')).join('')
}

class SizedStdout extends EventEmitter {
  constructor(readonly width: number) {
    super()
  }
  get columns(): number {
    return this.width
  }
  get rows(): number {
    return 24
  }
  isTTY = true
  frame = ''
  write = (chunk: string | Uint8Array): boolean => {
    this.frame = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  }
}

class SizedStdin extends EventEmitter {
  isTTY = true
  setEncoding(): void {}
  setRawMode(): void {}
  resume(): void {}
  pause(): void {}
  ref(): void {}
  unref(): void {}
  read(): null {
    return null
  }
}

function renderAtColumns(tree: React.ReactElement, columns: number): { read: () => string; unmount: () => void } {
  const stdout = new SizedStdout(columns)
  const stderr = new SizedStdout(columns)
  const instance = inkRender(tree, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stderr: stderr as unknown as NodeJS.WriteStream,
    stdin: new SizedStdin() as unknown as NodeJS.ReadStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  return { read: () => stdout.frame, unmount: () => instance.unmount() }
}

describe('Footer — running', () => {
  test('renders single dim line: <spinner> <verb>… <elapsed>s ↓<input> ↑<output> (esc to interrupt)', () => {
    const { lastFrame } = render(
      <Footer
        model="claude-opus-4-7"
        mode="workspace-write"
        terseMode="off"
        cwd="/tmp"
        turn={makeRunning()}
        exitHintActive={false}
      />,
    )
    const out = strip(lastFrame() ?? '')
    expect(out).toMatch(/[◌○◎◉]\s+Crystallising…\s+39s\s+↓1234\s+↑754\s+\(esc to interrupt\)/)
  })

  test('omits a token glyph entirely when its count is zero', () => {
    const turn = makeRunning({ tokens: { inputTokens: 0, outputTokens: 754 } })
    const { lastFrame } = render(
      <Footer
        model="claude-opus-4-7"
        mode="workspace-write"
        terseMode="off"
        cwd="/tmp"
        turn={turn}
        exitHintActive={false}
      />,
    )
    const out = strip(lastFrame() ?? '')
    expect(out).toContain('↑754')
    expect(out).not.toContain('↓0')
    expect(out).toContain('(esc to interrupt)')
  })

  test('advances the elapsed time on its own clock, with no parent re-render', async () => {
    const { lastFrame, unmount } = render(
      <Footer
        model="claude-opus-4-7"
        mode="workspace-write"
        terseMode="off"
        cwd="/tmp"
        turn={makeRunning({ startedAt: Date.now() })}
        exitHintActive={false}
      />,
    )
    const first = strip(lastFrame() ?? '')
    await Bun.sleep(350)
    expect(strip(lastFrame() ?? '')).not.toBe(first)
    unmount()
  })
})

describe('Footer — idle', () => {
  test('does not render the running-line glyph when idle', () => {
    const { lastFrame } = render(
      <Footer
        model="claude-opus-4-7"
        mode="workspace-write"
        terseMode="off"
        cwd="/tmp"
        branch="main"
        turn={IDLE}
        exitHintActive={false}
      />,
    )
    const out = strip(lastFrame() ?? '')
    expect(out).not.toContain('(esc to interrupt)')
    expect(out).toContain('Opus 4.7')
    expect(out).not.toContain('claude-opus-4-7')
    expect(out).toContain('git:(main)')
  })

  test('uses clean model labels for explicit model statusline fields', () => {
    const { lastFrame } = render(
      <Footer
        model="claude-sonnet-4-20250514"
        mode="workspace-write"
        terseMode="off"
        effort="medium"
        cwd="/tmp"
        turn={IDLE}
        exitHintActive={false}
        statusline={{ useThemeColors: true, fields: ['model', 'model-with-reasoning'] }}
      />,
    )
    const out = strip(lastFrame() ?? '')
    expect(out).toContain('Sonnet 4')
    expect(out).toContain('Sonnet 4 · medium')
    expect(out).not.toContain('claude-sonnet-4-20250514')
  })

  test('shows workspace leaf and context percentage when stats are available', () => {
    const { lastFrame } = render(
      <Footer
        model="claude-opus-4-7"
        mode="workspace-write"
        terseMode="off"
        cwd="/Users/rushout/Desktop/Orchentra"
        turn={IDLE}
        exitHintActive={false}
        contextStats={{ estimatedTokens: 50_000, contextWindowTokens: 200_000, compactThresholdRatio: 0.8 }}
      />,
    )
    const out = strip(lastFrame() ?? '')
    expect(out).toContain('Orchentra')
    expect(out).toContain('ctx 25%')
  })

  test('shows an explicit danger warning for danger-full-access mode', () => {
    const { lastFrame } = render(
      <Footer
        model="claude-opus-4-7"
        mode="danger-full-access"
        terseMode="off"
        cwd="/tmp"
        turn={IDLE}
        exitHintActive={false}
      />,
    )
    const out = strip(lastFrame() ?? '')
    expect(out).toContain('danger-full-access ⚠')
  })

  test('shows that allow mode skips permission prompts', () => {
    const { lastFrame } = render(
      <Footer model="claude-opus-4-7" mode="allow" terseMode="off" cwd="/tmp" turn={IDLE} exitHintActive={false} />,
    )
    const out = strip(lastFrame() ?? '')
    expect(out).toContain('allow ⚠ skip permissions')
  })

  test('names the exit key in the double-press hint', () => {
    const ctrlD = render(
      <Footer
        model="claude-opus-4-7"
        mode="workspace-write"
        terseMode="off"
        cwd="/tmp"
        turn={IDLE}
        exitHintActive
        exitHintKey="ctrl+d"
      />,
    )
    expect(strip(ctrlD.lastFrame() ?? '')).toContain('press Ctrl+D again to exit')

    const ctrlC = render(
      <Footer
        model="claude-opus-4-7"
        mode="workspace-write"
        terseMode="off"
        cwd="/tmp"
        turn={IDLE}
        exitHintActive
        exitHintKey="ctrl+c"
      />,
    )
    expect(strip(ctrlC.lastFrame() ?? '')).toContain('press Ctrl+C again to exit')
  })

  test('shows terse mode when enabled', () => {
    const { lastFrame } = render(
      <Footer
        model="claude-opus-4-7"
        mode="workspace-write"
        terseMode="full"
        cwd="/tmp"
        turn={IDLE}
        exitHintActive={false}
      />,
    )
    const out = strip(lastFrame() ?? '')
    expect(out).toContain('terse:full')
  })
})

describe('Footer — background tasks', () => {
  test('shows a pluralized indicator counting only running/pending tasks', () => {
    const { lastFrame } = render(
      <Footer
        model="claude-opus-4-7"
        mode="workspace-write"
        terseMode="off"
        cwd="/tmp"
        turn={IDLE}
        exitHintActive={false}
        tasks={[makeTask('running'), makeTask('pending'), makeTask('completed')]}
      />,
    )
    const out = strip(lastFrame() ?? '')
    expect(out).toContain('⚙ 2 tasks')
  })

  test('uses the singular noun for exactly one active task', () => {
    const { lastFrame } = render(
      <Footer
        model="claude-opus-4-7"
        mode="workspace-write"
        terseMode="off"
        cwd="/tmp"
        turn={IDLE}
        exitHintActive={false}
        tasks={[makeTask('running')]}
      />,
    )
    const out = strip(lastFrame() ?? '')
    expect(out).toContain('⚙ 1 task')
    expect(out).not.toContain('tasks')
  })

  test('renders nothing when every task is terminal', () => {
    const { lastFrame } = render(
      <Footer
        model="claude-opus-4-7"
        mode="workspace-write"
        terseMode="off"
        cwd="/tmp"
        turn={IDLE}
        exitHintActive={false}
        tasks={[makeTask('completed'), makeTask('failed'), makeTask('cancelled')]}
      />,
    )
    const out = strip(lastFrame() ?? '')
    expect(out).not.toContain('⚙')
    expect(out).not.toContain('task')
  })

  test('renders nothing when the task list is empty or undefined', () => {
    const empty = render(
      <Footer
        model="claude-opus-4-7"
        mode="workspace-write"
        terseMode="off"
        cwd="/tmp"
        turn={IDLE}
        exitHintActive={false}
        tasks={[]}
      />,
    )
    expect(strip(empty.lastFrame() ?? '')).not.toContain('⚙')

    const absent = render(
      <Footer
        model="claude-opus-4-7"
        mode="workspace-write"
        terseMode="off"
        cwd="/tmp"
        turn={IDLE}
        exitHintActive={false}
      />,
    )
    expect(strip(absent.lastFrame() ?? '')).not.toContain('⚙')
  })
})

describe('subscription status', () => {
  const props = {
    model: 'gpt-5.5',
    mode: 'workspace-write',
    terseMode: 'off',
    cwd: '/tmp',
    exitHintActive: false,
    turn: { state: 'idle', tokens: { inputTokens: 100000, outputTokens: 123 } },
  } as const
  test('shows empty and full five-cell bars for remaining quota', () => {
    const expiresAtMs = Date.now() + 60_000
    const { lastFrame, unmount } = render(
      <Footer
        {...props}
        statusline={{ useThemeColors: true, fields: ['weekly-limit', 'five-hour-limit'] }}
        subscription={{
          fiveHour: { remainingPercent: 0, expiresAtMs },
          weekly: { remainingPercent: 100, expiresAtMs },
        }}
      />,
    )
    expect(strip(lastFrame() ?? '')).toContain('week 100% left █████ · 5h 0% left ░░░░░')
    unmount()
  })

  test('renders invalid percentages as unknown without bars', () => {
    const expiresAtMs = Date.now() + 60_000
    const { lastFrame, unmount } = render(
      <Footer
        {...props}
        statusline={{ useThemeColors: true, fields: ['five-hour-limit', 'weekly-limit'] }}
        subscription={{
          fiveHour: { remainingPercent: Number.NaN, expiresAtMs },
          weekly: { remainingPercent: 101, expiresAtMs },
        }}
      />,
    )
    expect(strip(lastFrame() ?? '')).toContain('5h unknown · week unknown')
    expect(lastFrame()).not.toMatch(/[█░%]/)
    unmount()
  })

  test('shows remaining quota and reset instead of estimated spend, then expires while idle', async () => {
    const reset = Date.now() + 150
    const { lastFrame, unmount } = render(
      <Footer
        {...props}
        statusline={{ useThemeColors: true, fields: ['five-hour-limit', 'weekly-limit', 'session-cost'] }}
        subscription={{ fiveHour: { remainingPercent: 73, resetsAtMs: reset, expiresAtMs: reset } }}
      />,
    )
    expect(strip(lastFrame() ?? '')).toMatch(/5h 73% left ↻ \d\d:\d\d.*week unknown/)
    expect(strip(lastFrame() ?? '').match(/[█░]+/g)).toEqual(['████░'])
    expect(lastFrame()).not.toContain('$')
    await Bun.sleep(250)
    expect(lastFrame()).toContain('5h unknown')
    expect(lastFrame()).not.toMatch(/[█░]/)
    unmount()
  })
  test('defaults to unknown on subscriptions and only shows cost when enabled on metered routes', () => {
    expect(render(<Footer {...props} subscription={{}} />).lastFrame()).toContain('5h unknown')
    const frame = render(<Footer {...props} />).lastFrame()
    expect(frame).not.toContain('$')
    expect(frame).not.toContain('unknown')
    expect(
      render(<Footer {...props} statusline={{ useThemeColors: true, fields: ['session-cost'] }} />).lastFrame(),
    ).toContain('$')
  })
  test('keeps both quota percentages and resets visible at 80 columns with a long cwd/branch', async () => {
    const now = Date.now()
    const fiveReset = now + 2 * 60 * 60 * 1000
    const weekReset = now + 46 * 60 * 60 * 1000
    const expires = now + 7 * 24 * 60 * 60 * 1000
    const formatReset = (ms: number, weekday: boolean): string =>
      new Date(ms).toLocaleString('en-GB', {
        weekday: weekday ? 'short' : undefined,
        hour: '2-digit',
        minute: '2-digit',
      })
    const { read, unmount } = renderAtColumns(
      <Footer
        {...props}
        cwd="/tmp/a-very-long-project-directory-name-for-quota-testing"
        branch="feature/an-extremely-long-branch-name-for-exhaustive-quota-testing"
        subscription={{
          fiveHour: { remainingPercent: 73, resetsAtMs: fiveReset, expiresAtMs: expires },
          weekly: { remainingPercent: 91, resetsAtMs: weekReset, expiresAtMs: expires },
        }}
      />,
      80,
    )
    await Bun.sleep(20)
    const out = strip(read())
    unmount()
    expect(out).toContain('73% left')
    expect(out).toContain('91% left')
    expect(out).toContain(formatReset(fiveReset, false))
    expect(out).toContain(formatReset(weekReset, true))
    expect(out.match(/↻/g)).toHaveLength(2)
    const lines = out.split('\n').filter((line) => line.trim().length > 0)
    expect(lines.some((line) => line.includes('5h') && line.includes('week'))).toBe(true)
    for (const line of lines) expect(Bun.stringWidth(line.trimEnd())).toBeLessThanOrEqual(80)
  })
})

describe('ultra-narrow quota line', () => {
  const expires = Date.now() + 60_000
  async function frameAt(columns: number): Promise<string> {
    const { read, unmount } = renderAtColumns(
      <Footer
        model="gpt-5.5"
        mode="workspace-write"
        terseMode="off"
        cwd="/tmp"
        turn={IDLE}
        exitHintActive={false}
        statusline={{ useThemeColors: true, fields: ['model', 'five-hour-limit', 'weekly-limit'] }}
        subscription={{
          fiveHour: { remainingPercent: 73, expiresAtMs: expires },
          weekly: { remainingPercent: 91, expiresAtMs: expires },
        }}
      />,
      columns,
    )
    await Bun.sleep(20)
    const out = strip(read())
    unmount()
    return out
  }
  const quotaLines = (out: string): string[] =>
    out
      .split('\n')
      .slice(1)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)

  test('keeps both bare percentages when they exactly fit', async () => {
    expect(quotaLines(await frameAt(22))).toEqual(['5h 73% · week 91%'])
  })

  test('drops whole segments instead of chopping a percentage', async () => {
    for (const columns of [21, 18, 11]) {
      expect(quotaLines(await frameAt(columns))).toEqual(['5h 73%'])
    }
  })

  test('renders no quota line when not even the first segment fits', async () => {
    expect(quotaLines(await frameAt(10))).toEqual([])
  })

  async function frameQuotaFirstAt(columns: number): Promise<string> {
    const { read, unmount } = renderAtColumns(
      <Footer
        model="gpt-5.5"
        mode="workspace-write"
        terseMode="off"
        cwd="/tmp"
        turn={IDLE}
        exitHintActive={false}
        statusline={{ useThemeColors: true, fields: ['five-hour-limit', 'weekly-limit', 'model'] }}
        subscription={{
          fiveHour: { remainingPercent: 73, expiresAtMs: expires },
          weekly: { remainingPercent: 91, expiresAtMs: expires },
        }}
      />,
      columns,
    )
    await Bun.sleep(20)
    const out = strip(read())
    unmount()
    return out
  }

  test('quota-first keeps whole percentages on the second line when they fit', async () => {
    expect(quotaLines(await frameQuotaFirstAt(22))).toEqual(['5h 73% · week 91%'])
    expect(quotaLines(await frameQuotaFirstAt(18))).toEqual(['5h 73%'])
  })

  test('quota-first drops the quota whole instead of clipping a percentage at 10 columns or fewer', async () => {
    for (const columns of [10, 9, 8]) {
      const out = await frameQuotaFirstAt(columns)
      expect(out).not.toContain('5h')
      expect(out).not.toContain('week')
      expect(out).not.toContain('73')
      expect(out).not.toContain('91')
    }
  })

  test('drops bars rather than wrapping an otherwise single-line footer', async () => {
    const out = await frameQuotaFirstAt(48)
    expect(out).toContain('5h 73% left · week 91% left · gpt 5.5')
    expect(out).not.toMatch(/[█░]/)
  })

  test('quota-first preserves wide single-line order', async () => {
    const out = await frameQuotaFirstAt(80)
    expect(out.match(/[█░]+/g)).toEqual(['████░', '█████'])
    expect(out).toContain('5h 73% left')
    expect(out).toContain('week 91% left')
    expect(out).toContain('gpt 5.5')
    expect(out.indexOf('5h 73% left')).toBeLessThan(out.indexOf('week 91% left'))
    expect(out.indexOf('week 91% left')).toBeLessThan(out.indexOf('gpt 5.5'))
    const lines = out.split('\n').filter((line) => line.trim().length > 0)
    expect(lines).toHaveLength(1)
  })
})
