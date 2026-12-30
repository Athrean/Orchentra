import React, { useReducer } from 'react'
import { expect, test } from 'bun:test'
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
const noop = () => {}
function Screen() {
  const [state, dispatch] = useReducer(reducer, initialState({ model: 'm', mode: 'prompt' }))
  const panels = useFactory(cli, state, '/unused', useColumns())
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
        generation={0}
        streamingRowId="a"
        rows={[{ kind: 'assistant', id: 'a', text: prose }]}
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
function at(cols: number, element: React.ReactElement) {
  const app = render(<></>)
  Object.defineProperty(app.stdout, 'columns', { value: cols })
  app.rerender(element)
  return app
}
function fits(frame: string, cols: number) {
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
  const key = async (s: string) => {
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
