import React, { useReducer } from 'react'
import * as childProcess from 'node:child_process'
import * as sessionConfig from '../../src/session-config'
import { expect, spyOn, test } from 'bun:test'
import { useInput } from 'ink'
import { render } from 'ink-testing-library'
import { CommandRegistry } from '../../src/commands/registry'
import type { LiveCli } from '../../src/live-cli'
import { DEFAULT_STATUSLINE_CONFIG } from '../../src/statusline'
import { ActiveFlowHost } from '../../src/tui/app/ActiveFlowHost'
import { useColumns } from '../../src/tui/columns'
import { useFactory } from '../../src/tui/components/Factory'
import { Transcript, TranscriptRowView } from '../../src/tui/components/Transcript'
import { handleMainInput } from '../../src/tui/input/key-handler'
import { buildKeybindings } from '../../src/tui/keybindings/registry'
import { initialState, reducer } from '../../src/tui/reducer'

const cli = {
  getSessionId: () => 'session-a',
  getContextStats: () => ({ estimatedTokens: 40, contextWindowTokens: 100 }),
  listTaskSummaries: () => [{ id: 'worker-a', status: 'running', prompt: 'Review files' }],
} as unknown as LiveCli
const registry = new CommandRegistry()
const keybindings = buildKeybindings()
const prose = 'alpha bravo charlie delta echo foxtrot '.repeat(5).trim()
const noop = (): void => {}
function Screen({ client = cli, generation = 0 }: { client?: LiveCli; generation?: number }): React.ReactElement {
  const [state, dispatch] = useReducer(reducer, initialState({ model: 'm', mode: 'prompt' }))
  const panels = useFactory(client, state, '/unused', useColumns())
  useInput(
    (input, key) =>
      handleMainInput({
        input,
        key,
        state,
        dispatch,
        cli,
        keybindings,
        exit: noop,
        chordEditor: () => false,
        submitTurn: async () => {},
        isMultilineModal: false,
        collapseMultilineModal: noop,
      }),
    { isActive: !state.activeFlow },
  )
  return (
    <>
      <Transcript
        left={panels.left}
        right={panels.right}
        generation={generation}
        streamingRowId="a"
        rows={[
          { kind: 'assistant', id: 'old', text: 'history' },
          { kind: 'assistant', id: 'a', text: prose },
        ]}
      />
      {panels.swarm}
      <ActiveFlowHost
        cli={cli}
        registry={registry}
        dispatch={dispatch}
        getState={() => state}
        flow={state.activeFlow}
        statuslineConfig={DEFAULT_STATUSLINE_CONFIG}
        setStatuslineConfig={noop}
        onView={panels.toggle}
        exit={noop}
      />
    </>
  )
}
function at(cols: number, element: React.ReactElement): ReturnType<typeof render> {
  const app = render(<></>)
  Object.defineProperty(app.stdout, 'columns', { value: cols, configurable: true })
  app.rerender(element)
  return app
}
function fits(frame: string, cols: number): void {
  for (const line of frame.split('\n')) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(cols)
}
for (const cols of [60, 80, 100, 110, 140]) {
  test(`factory at ${cols} columns`, () => {
    const app = at(cols, <Screen />)
    try {
      const frame = app.lastFrame() ?? ''
      fits(frame, cols)
      expect(frame).toContain('alpha bravo')
      expect(frame.includes('Worktrees')).toBe(cols >= 110)
      expect(frame.includes('ctx 40%')).toBe(cols >= 110)
      expect(frame.includes('Review files')).toBe(cols >= 110)
    } finally {
      app.unmount()
    }
  })
  test(`structured output at ${cols} columns`, () => {
    const text = `- ${prose}\n\n1. ${prose}\n\n| file | text |\n| --- | --- |\n| 中文 | **${prose}** |`
    const app = at(
      cols,
      <>
        <TranscriptRowView row={{ kind: 'assistant', id: 'a', text }} />
        <TranscriptRowView row={{ kind: 'tool_result', id: 'b', preview: prose, isError: false, expanded: true }} />
        <TranscriptRowView
          row={{ kind: 'tool_result', id: 'c', preview: `+${prose}\n-old`, isError: false, expanded: true }}
        />
      </>,
    )
    try {
      const frame = app.lastFrame() ?? ''
      fits(frame, cols)
      expect(frame).toContain('中文')
      expect(frame).toContain('⎿  alpha')
      expect(frame).toContain('add  +alpha')
      expect(frame).toMatch(/• alpha.*\n {5}\w/)
      expect(frame).toMatch(/1\. alpha.*\n {6}\w/)
      expect(frame.match(/\bfoxtrot\b/g)?.length).toBe(25)
    } finally {
      app.unmount()
    }
  })
}
test('Ctrl+P fuzzy Zen toggle and Swarm', async () => {
  const app = at(140, <Screen />)
  const key = async (s: string): Promise<void> => {
    app.stdin.write(s)
    await Bun.sleep(50)
  }
  try {
    await key('\x10')
    expect(app.lastFrame()).toContain('Command palette')
    await key('zn')
    await key('\r')
    expect(app.lastFrame()).not.toContain('Worktrees')
    await key('\x10')
    await key('swrm')
    await key('\r')
    expect(app.lastFrame()).toContain('Swarm · 1')
    await key('\x10')
    await key('zen')
    await key('\r')
    expect(app.lastFrame()).toContain('Worktrees')
  } finally {
    app.unmount()
  }
})

test('manual panels fit through resize and sidebar toggles without replaying history', async () => {
  const long = '中文🚀'.repeat(60)
  const client = {
    ...cli,
    getSessionId: () => long,
    getGoal: () => ({ objective: long }),
    getContextStats: () => ({ estimatedTokens: 100, contextWindowTokens: 100 }),
    listTaskSummaries: () => [{ id: 'worker', status: 'running', prompt: long }],
  } as LiveCli
  const git = spyOn(childProcess, 'execFile').mockImplementation((...args: unknown[]) => {
    const [, command, , done] = args
    if (Array.isArray(command) && typeof done === 'function') {
      done(null, command.includes('worktree') ? `worktree /${long}\0` : ` M ${long}\0`)
    }
    return new childProcess.ChildProcess()
  })
  const trust = spyOn(sessionConfig, 'isWorkspaceTrusted').mockReturnValue(true)
  const app = at(40, <Screen client={client} />)
  let generation = 0
  app.stdout.prependListener('resize', () => {
    queueMicrotask(() => app.rerender(<Screen client={client} generation={++generation} />))
  })
  async function toggle(command: string): Promise<void> {
    for (const key of ['\x10', command, '\r']) {
      app.stdin.write(key)
      await Bun.sleep(50)
    }
  }
  function check(cols: number, left: boolean, right: boolean): void {
    const frame = app.lastFrame() ?? ''
    fits(frame, cols)
    expect(frame.includes('Worktrees')).toBe(left)
    expect(frame.includes('ctx 100%')).toBe(right)
    if (left) {
      expect(frame).toContain('running 中文🚀')
      expect(frame).toMatch(/› unused.*\n +中文🚀/)
    }
    if (right) {
      expect(frame).toContain('M 中文🚀')
      expect(frame).toContain(`${'━'.repeat(Math.min(10, cols - 11))} ctx 100%`)
    }
    if (left && right) {
      if (cols < 48) {
        expect(frame).toContain(`\n${'─'.repeat(cols)}\n Modified`)
        expect(frame).toContain('中文🚀'.repeat(Math.floor((cols - 3) / 6)))
      } else if (cols < 110) {
        expect(frame).toMatch(/Session +Modified/)
      } else {
        expect(frame).toMatch(/Session +● alpha.*Modified/)
      }
    }
    const available = cols < 110 ? cols : cols - 24 * (Number(left) + Number(right))
    expect(frame).toContain(available >= 40 ? 'alpha bravo charlie delta echo' : 'alpha bravo')
  }
  async function resize(cols: number): Promise<void> {
    Object.defineProperty(app.stdout, 'columns', { value: cols })
    app.stdout.emit('resize')
    await Bun.sleep(20)
  }
  try {
    check(40, false, false)
    await toggle('zen')
    check(40, true, true)
    for (const cols of [17, 18, 19, 22, 23, 24, 25, 47, 48, 80, 109, 110, 140, 40]) {
      await resize(cols)
      check(cols, true, true)
    }
    await toggle('left')
    check(40, false, true)
    await resize(140)
    check(140, false, true)
    await toggle('left')
    check(140, true, true)
    await resize(40)
    check(40, true, true)
    await toggle('right')
    check(40, true, false)
    // Ink debug frames include the entire accumulated Static prefix on each write.
    for (const frame of app.frames) {
      if (frame.trim()) expect(frame.match(/history/g)?.length).toBe(1)
    }
  } finally {
    app.unmount()
    trust.mockRestore()
    git.mockRestore()
  }
})
