import { expect, spyOn, test } from 'bun:test'
import type { RuntimeEvent } from '@orchentra/cli-core'
import { createTextSink } from '../../src/tui/app/runtime-events'
import React from 'react'
import { render } from 'ink-testing-library'
import { CommandRegistry } from '../../src/commands/registry'
import type { LiveCli } from '../../src/live-cli'
import * as modelCatalog from '../../src/model-catalog-cache'
import * as sessionConfig from '../../src/session-config'
import * as history from '../../src/tui/hooks/useHistory'
import { Tui } from '../../src/tui/Tui'

const noop = (): void => {}
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30))

test.each(['resolved', 'rejected', 'slash'])(
  'submitTurn preserves streamed text on a %s turn without done',
  async (result) => {
    // Keep the mounted TUI away from the real home directory and the network.
    const spies = [
      spyOn(sessionConfig, 'isWorkspaceTrusted').mockReturnValue(true),
      spyOn(history, 'loadHistory').mockResolvedValue([]),
      spyOn(history, 'appendHistory').mockResolvedValue(),
      spyOn(modelCatalog, 'refreshModelCatalog').mockResolvedValue({ catalog: [], results: [], fromCache: true }),
    ]
    let emit: (event: RuntimeEvent) => void = noop
    const prompts: string[] = []
    const cli = {
      runTurn: async (input: string) => {
        prompts.push(input)
        emit({ kind: 'text', delta: 'before' })
        emit({ kind: 'text', delta: '-failure' })
        if (result === 'rejected') throw new Error('turn-exploded')
      },
      getModel: () => 'm',
      getPermissionMode: () => 'prompt',
      getTerseMode: () => 'off',
      getSessionId: () => 'session-a',
      getContextStats: () => ({ estimatedTokens: 0, contextWindowTokens: 100 }),
      listTaskSummaries: () => [],
      getGoal: () => null,
      setEventSink: (sink: typeof emit | null) => {
        emit = sink ?? noop
      },
      consumeStartupNotices: () => [],
      setAskUser: noop,
      setAskToolUser: noop,
      setNotifyDeny: noop,
      setNotifyPolicy: noop,
      setPermissionMode: noop,
    } as unknown as LiveCli
    const registry = new CommandRegistry()
    registry.register({
      spec: { name: 'stream', aliases: [], summary: 'stream text' },
      async execute(_args, ctx) {
        await ctx.runTurn?.('hello')
        return true
      },
    })
    const app = render(<Tui cli={cli} registry={registry} cwd="/unused" model="m" mode="prompt" />)
    try {
      await tick()
      app.stdin.write(result === 'slash' ? '/stream hello' : 'hello')
      await tick()
      app.stdin.write('\r')
      await tick()
      expect(prompts).toEqual(['hello'])
      const frame = Bun.stripANSI(app.lastFrame() ?? '')
      expect(frame.match(/before-failure/g)).toHaveLength(1)
      if (result === 'rejected') {
        expect(frame.indexOf('turn-exploded')).toBeGreaterThan(frame.indexOf('before-failure'))
      }
    } finally {
      app.unmount()
      for (const spy of spies) spy.mockRestore()
    }
  },
)

test('adjacent text dispatches twice for a synchronous burst and precedes the next event', async () => {
  const events: RuntimeEvent[] = []
  const sink = createTextSink((event) => events.push(event))
  const chunks = Array.from({ length: 500 }, (_, i) => String(i))
  for (const delta of chunks) sink.push({ kind: 'text', delta })
  expect(events).toEqual([{ kind: 'text', delta: '0' }])
  const boundary = { kind: 'error', message: 'stop', retryable: false } as const
  sink.push(boundary)
  sink.push({ kind: 'text', delta: 'next' })
  expect(events).toEqual([
    { kind: 'text', delta: '0' },
    { kind: 'text', delta: chunks.slice(1).join('') },
    boundary,
    { kind: 'text', delta: 'next' },
  ])
  sink.push({ kind: 'text', delta: 'discard' })
  sink.dispose()
  sink.push({ kind: 'text', delta: 'late' })
  await tick()
  expect(events).toHaveLength(4)
})

test('buffered text reaches the sink even without a boundary', async () => {
  const events: RuntimeEvent[] = []
  const sink = createTextSink((event) => events.push(event))
  for (const delta of 'abc') sink.push({ kind: 'text', delta })
  await tick()
  expect(events).toEqual([
    { kind: 'text', delta: 'a' },
    { kind: 'text', delta: 'bc' },
  ])
  sink.push({ kind: 'text', delta: 'after idle' })
  expect(events.at(-1)).toEqual({ kind: 'text', delta: 'after idle' })
  sink.dispose()
})
