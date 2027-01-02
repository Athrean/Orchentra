import React, { useReducer } from 'react'
import * as childProcess from 'node:child_process'
import * as sessionConfig from '../../src/session-config'
import { expect, spyOn, test } from 'bun:test'
import { useInput } from 'ink'
import { todoWriteTool } from '@orchentra/cli-tools'
import { render } from 'ink-testing-library'
import { CommandRegistry } from '../../src/commands/registry'
import type { LiveCli } from '../../src/live-cli'
import { DEFAULT_STATUSLINE_CONFIG } from '../../src/statusline'
import { ActiveFlowHost } from '../../src/tui/app/ActiveFlowHost'
import { useColumns } from '../../src/tui/columns'
import { CommandPalette } from '../../src/tui/components/CommandPalette'
import { useFactory } from '../../src/tui/components/Factory'
import { Transcript, TranscriptRowView } from '../../src/tui/components/Transcript'
import { handleMainInput } from '../../src/tui/input/key-handler'
import { buildKeybindings } from '../../src/tui/keybindings/registry'
import { initialState, reducer } from '../../src/tui/reducer'
import type { TranscriptRow } from '../../src/tui/types'

const cli = {
  getSessionId: () => 'session-a',
  getContextStats: () => ({ estimatedTokens: 40, contextWindowTokens: 100 }),
  listTaskSummaries: () => [{ id: 'worker-a', status: 'running', prompt: 'Review files' }],
} as unknown as LiveCli
const registry = new CommandRegistry()
const keybindings = buildKeybindings()
const prose = 'alpha bravo charlie delta echo foxtrot '.repeat(5).trim()
const noop = (): void => {}
function Screen({
  client = cli,
  generation = 0,
  transcript = [],
}: {
  client?: LiveCli
  generation?: number
  transcript?: TranscriptRow[]
}): React.ReactElement {
  const [state, dispatch] = useReducer(reducer, { ...initialState({ model: 'm', mode: 'prompt' }), transcript })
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
      expect(frame).toContain('● 中文🚀')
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

test('a fresh session hides the panels until there is something to show', () => {
  const quiet = { getSessionId: () => 'session-a' } as unknown as LiveCli
  const Panels = ({ started }: { started: boolean }): React.ReactElement => {
    const state = initialState({ model: 'm', mode: 'prompt' })
    const rows = started ? [{ kind: 'user' as const, id: 'u', text: 'go' }] : []
    const panels = useFactory(quiet, { ...state, transcript: rows }, '/unused', 140)
    return (
      <>
        {panels.left}
        {panels.right}
      </>
    )
  }
  const app = render(<Panels started={false} />)
  try {
    expect(app.lastFrame()?.trim()).toBe('')
    app.rerender(<Panels started />)
    expect(app.lastFrame()).toContain('Modified')
    expect(app.lastFrame()).not.toContain('No active plan')
    expect(app.lastFrame()).not.toContain('Agents')
  } finally {
    app.unmount()
  }
})

async function runTodoWrite(id: string, todos: unknown): Promise<TranscriptRow> {
  const ctx = { sharedState: {} } as Parameters<typeof todoWriteTool.execute>[1]
  const result = await todoWriteTool.execute({ todos }, ctx)
  return {
    kind: 'tool_result',
    id,
    name: 'todo_write',
    preview: result.content,
    isError: result.isError,
    expanded: false,
  }
}

function Panels({
  client,
  rows,
  workers,
}: {
  client: LiveCli
  rows: TranscriptRow[]
  workers?: Record<string, string[]>
}): React.ReactElement {
  const state = { ...initialState({ model: 'm', mode: 'prompt' }), transcript: rows }
  const panels = useFactory(client, state, '/unused', 140, workers)
  return (
    <>
      {panels.left}
      {panels.right}
    </>
  )
}

test('each subagent and worker row carries its own status marker', async () => {
  const statuses = ['completed', 'failed', 'cancelled', 'pending'] as const
  const marks = { completed: '✓', failed: '✕', cancelled: '⊘', pending: '○' }
  for (const status of statuses) {
    const client = { ...cli, listTaskSummaries: () => [{ id: 'task-a', status, createdAt: '' }] } as LiveCli
    const app = at(140, <Screen client={client} transcript={[{ kind: 'user', id: 'u', text: 'go' }]} />)
    try {
      // Finished tasks stay out of the sidebar until Swarm asks for them.
      expect(app.lastFrame()?.includes('task-a')).toBe(status === 'pending')
      for (const key of ['\x10', 'swarm', '\r']) {
        app.stdin.write(key)
        await Bun.sleep(50)
      }
      expect(app.lastFrame()).toContain(`${marks[status]} task-a`)
      fits(app.lastFrame() ?? '', 140)
    } finally {
      app.unmount()
    }
  }
  const workers = { call: ['Worker one', 'Worker two'] }
  const app = render(<Panels client={cli} rows={[]} workers={workers} />)
  try {
    expect(app.lastFrame()).toContain('Agents · 3')
    for (const name of ['Worker one', 'Worker two', 'Review files']) expect(app.lastFrame()).toContain(`● ${name}`)
    app.rerender(<Panels client={cli} rows={[]} workers={{}} />)
    expect(app.lastFrame()).toContain('Agents · 1')
    expect(app.lastFrame()).not.toContain('Worker')
  } finally {
    app.unmount()
  }
})

test('Plan progress counts only real todo_write results and falls back to the goal', async () => {
  const quiet = { getSessionId: () => 'session-a' } as unknown as LiveCli
  const withGoal = { ...quiet, getGoal: () => ({ objective: 'Ship it', createdAt: '' }) } as LiveCli
  const user: TranscriptRow = { kind: 'user', id: 'u', text: '[x] not a todo' }
  const first = await runTodoWrite('first', [
    { content: 'Read\nthe spec', status: 'completed' },
    { content: 'Write code', status: 'in_progress' },
    { content: 'Test it' },
  ])
  const failed = await runTodoWrite('failed', 'bad input')
  const second = await runTodoWrite('second', [
    { content: 'Read', status: 'completed' },
    { content: 'Write', status: 'completed' },
  ])
  const empty = await runTodoWrite('empty', [])
  const app = render(<Panels client={quiet} rows={[user]} />)
  const show = (client: LiveCli, ...rows: TranscriptRow[]): string => {
    app.rerender(<Panels client={client} rows={[user, ...rows]} />)
    return app.lastFrame() ?? ''
  }
  try {
    expect(app.lastFrame()).not.toContain('Plan')
    const frame = show(quiet, first)
    expect(frame).toContain('Plan · 1/3')
    for (const line of ['[x] Read the spec', '[>] Write code', '[ ] Test it']) expect(frame).toContain(line)
    expect(show(quiet, first, failed)).toContain('Plan · 1/3')
    expect(show(quiet, first, failed, second)).toContain('Plan · 2/2')
    expect(show(quiet, first, failed, second, empty)).not.toContain('Plan')
    const live = {
      ...quiet,
      getPlanItems: () => [{ content: 'Read spec\n[x] embedded example', status: 'pending' }],
    } as unknown as LiveCli
    expect(show(live, first)).toContain('Plan · 0/1')
    const goal = show(withGoal)
    expect(goal).toMatch(/Plan *\n *Ship it/)
    expect(goal).not.toMatch(/Plan ·/)
  } finally {
    app.unmount()
  }
})

test('Ctrl+P collapses and expands Plan progress in place', async () => {
  const todos = await runTodoWrite('t', [{ content: 'Read spec', status: 'completed' }, { content: 'Write code' }])
  const app = at(140, <Screen transcript={[todos]} />)
  const toggle = async (command: string): Promise<string> => {
    for (const key of ['\x10', command, '\r']) {
      app.stdin.write(key)
      await Bun.sleep(50)
    }
    const frame = app.lastFrame() ?? ''
    fits(frame, 140)
    return frame
  }
  try {
    const before = app.lastFrame() ?? ''
    expect(before).toMatch(/Modified[^]*Plan · 1\/2[^]*Read spec[^]*ctx 40%/)
    const collapsed = await toggle('progress')
    expect(collapsed).toMatch(/Modified[^]*Plan · 1\/2 ▸[^]*ctx 40%/)
    expect(collapsed).not.toContain('Read spec')
    expect(collapsed).toContain('Worktrees')
    expect(await toggle('progress')).toBe(before)
    // Collapsing is not a request to open panels that Zen has hidden.
    expect(await toggle('zen')).not.toContain('Plan')
    expect(await toggle('progress')).not.toContain('Plan')
    expect(await toggle('zen')).toContain('Plan · 1/2 ▸')
  } finally {
    app.unmount()
  }
})

test('the Plan progress command moves no palette row and leaves /plan reachable', async () => {
  const commands = new CommandRegistry()
  for (const name of ['help', 'model', 'plan', 'status', 'theme', 'usage']) {
    commands.register({ spec: { name, aliases: [], summary: name }, execute: async () => true })
  }
  const picked: string[] = []
  const app = render(<CommandPalette views registry={commands} onPick={(c) => picked.push(c)} onCancel={noop} />)
  try {
    const names = [...(app.lastFrame() ?? '').matchAll(/ \/([a-z]+) /g)].map((match) => match[1])
    expect(names).toEqual(['zen', 'swarm', 'left', 'right', 'model', 'theme', 'help', 'plan', 'progress'])
    app.stdin.write('plan')
    await Bun.sleep(50)
    app.stdin.write('\r')
    await Bun.sleep(50)
    expect(picked).toEqual(['/plan'])
  } finally {
    app.unmount()
  }
})
