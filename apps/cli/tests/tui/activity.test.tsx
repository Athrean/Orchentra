import { TranscriptRowView } from '../../src/tui/transcript/TranscriptRowView'
import { describe, expect, test } from 'bun:test'
import React from 'react'
import { render } from 'ink-testing-library'
import { activityFor, SPINNER_NAMES, spinnerFrameAt } from '../../src/tui/activity'
import { handleRuntimeEvent } from '../../src/tui/app/runtime-events'
import { initialState, reducer } from '../../src/tui/reducer'
import { Footer } from '../../src/tui/status/Footer'
import type { RuntimeEvent } from '@orchentra/cli-core'
import type { TuiState } from '../../src/tui/types'

// Feeds real runtime events through the real handler and reducer.
function play(...events: unknown[]): TuiState {
  let state = initialState({ model: 'm', mode: 'workspace-write' })
  const dispatch = (action: Parameters<typeof reducer>[1]): void => {
    state = reducer(state, action)
  }
  const refs = {
    streamingIdRef: { current: null },
    reasoningIdRef: { current: null },
    toolCallNamesRef: { current: new Map<string, string>() },
  }
  dispatch({ type: 'transcript/push', row: { kind: 'user', id: 'u', text: 'go' } })
  for (const event of events) handleRuntimeEvent(event as RuntimeEvent, dispatch, refs)
  return state
}
const call = (id: string, name: string, input: unknown = {}): unknown => ({
  kind: 'tool_use',
  call: { id, name, input },
})
const result = (id: string): unknown => ({ kind: 'tool_result', result: { id, content: 'ok', isError: false } })
const bash = (command: string): string | null => activityFor(play(call('a', 'bash', { command }))).label

describe('activityFor', () => {
  test('follows a turn: thinking, tool, thinking, answering', () => {
    expect(activityFor(play()).label).toBeNull()
    expect(activityFor(play(call('a', 'read_file'))).label).toBe('Reading')
    expect(activityFor(play(call('a', 'read_file'), result('a'))).label).toBeNull()
    expect(activityFor(play(call('a', 'read_file'), result('a'), { kind: 'text', delta: 'hi' })).label).toBe(
      'Answering',
    )
  })

  test('parallel tools stay busy until the last one returns', () => {
    const both = [call('a', 'read_file'), call('b', 'grep_search')]
    expect(activityFor(play(...both)).label).toBe('Running 2 tools')
    expect(activityFor(play(...both, result('a'))).label).toBe('Searching')
    expect(activityFor(play(...both, result('b'), result('a'))).label).toBeNull()
  })

  test('a call abandoned by a retried stream does not look busy', () => {
    const state = play(
      { kind: 'tool_args_delta', toolUseId: 'x', toolName: 'write_file', partialJson: '{"pa' },
      { kind: 'reasoning', delta: 'again' },
    )
    expect(activityFor(state).label).toBeNull()
  })

  test('names the kind of shell command without guessing from file names', () => {
    expect(bash('cd app && bun run test')).toBe('Running tests')
    expect(bash('npm install zod')).toBe('Installing')
    expect(bash('bunx tsc --noEmit')).toBe('Building')
    expect(bash('cat test.ts')).toBe('Running a command')
  })

  test('unknown tools, even ones named like object members, get the generic label', () => {
    expect(activityFor(play(call('a', 'constructor'))).label).toBe('Calling a tool')
  })

  test('a question to the user wins over the tool waiting behind it', () => {
    const state = play(call('a', 'bash', { command: 'ls' }))
    const activeFlow = {
      kind: 'confirmation-prompt',
      request: {},
      resolve: () => {},
    } as unknown as TuiState['activeFlow']
    expect(activityFor({ ...state, activeFlow }).label).toBe('Asking to run')
  })
})

test('every spinner moves and keeps one width, so the label never shifts', () => {
  for (const name of SPINNER_NAMES) {
    const frames = Array.from({ length: 40 }, (_, tick) => spinnerFrameAt(name, tick))
    expect(new Set(frames).size).toBeGreaterThan(1)
    expect(new Set(frames.map((f) => Bun.stringWidth(f)))).toEqual(new Set([4]))
  }
})

test('the footer draws the activity and its spinner', () => {
  const state = play(call('a', 'read_file'))
  const { lastFrame } = render(
    <Footer
      model="m"
      mode="workspace-write"
      terseMode="off"
      cwd="/tmp"
      turn={{ ...state.turn, state: 'running', startedAt: Date.now(), verb: 'Mulling' }}
      activity={activityFor(state)}
      exitHintActive={false}
    />,
  )
  expect(lastFrame()).toMatch(/[▬╍]{4}/)
  // eslint-disable-next-line no-control-regex
  expect((lastFrame() ?? '').replace(/\x1b\[[0-9;]*m/g, '')).toContain('Reading…')
})

test('summary work supersedes stale tool labels until compaction finishes', () => {
  const state = play(call('a', 'read_file'))
  expect(activityFor(state, true).label).toBe('Compacting context')
  expect(activityFor(state, false).label).toBe('Reading')
})

test('only a normal, successful turn gets the idle check', () => {
  const running = reducer(play(), { type: 'turn/start' })
  const cancelled = reducer(running, { type: 'turn/cancelling' })
  expect(reducer(cancelled, { type: 'turn/end', succeeded: true }).turn.succeeded).toBeUndefined()
  expect(reducer(running, { type: 'turn/end' }).turn.succeeded).toBeUndefined()
  const finished = reducer(running, { type: 'turn/end', succeeded: true })
  expect(finished.turn.succeeded).toBe(true)
  expect(reducer(finished, { type: 'turn/start' }).turn.succeeded).toBeUndefined()
})

test('reduced motion keeps a stable frame and still names the action', async () => {
  const old = process.env.ORCHENTRA_REDUCED_MOTION
  process.env.ORCHENTRA_REDUCED_MOTION = '1'
  const state = reducer(play(), { type: 'turn/start' })
  const app = render(
    <Footer
      model="m"
      mode="workspace-write"
      terseMode="off"
      cwd="/tmp"
      turn={state.turn}
      activity={activityFor(state, true)}
      exitHintActive={false}
    />,
  )
  try {
    const first = Bun.stripANSI(app.lastFrame() ?? '')
    expect(first).toContain('Compacting context')
    await Bun.sleep(320)
    expect(Bun.stripANSI(app.lastFrame() ?? '')).toBe(first)
  } finally {
    app.unmount()
    if (old === undefined) delete process.env.ORCHENTRA_REDUCED_MOTION
    else process.env.ORCHENTRA_REDUCED_MOTION = old
  }
})

test('errors keep the provider message and avoid duplicate recovery instructions', () => {
  const frame = (message: string): React.ReactElement => (
    <TranscriptRowView row={{ kind: 'error', id: message, message }} width={80} />
  )
  const app = render(frame('Context length exceeded'))
  try {
    const out = Bun.stripANSI(app.lastFrame() ?? '')
    expect(out).toContain('Context length exceeded')
    expect(out).toContain('/compact')
    app.rerender(frame('Authentication failed. Run /login.'))
    expect(app.lastFrame()?.match(/\/login/g)).toHaveLength(1)
  } finally {
    app.unmount()
  }
})
