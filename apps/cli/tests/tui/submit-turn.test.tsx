import { expect, spyOn, test } from 'bun:test'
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

test('submitTurn reports a rejected runTurn in the transcript instead of leaking the rejection', async () => {
  // Keep the mounted TUI away from the real home directory and the network.
  const spies = [
    spyOn(sessionConfig, 'isWorkspaceTrusted').mockReturnValue(true),
    spyOn(history, 'loadHistory').mockResolvedValue([]),
    spyOn(history, 'appendHistory').mockResolvedValue(),
    spyOn(modelCatalog, 'refreshModelCatalog').mockResolvedValue({ catalog: [], results: [], fromCache: true }),
  ]
  const prompts: string[] = []
  const cli = {
    runTurn: async (input: string) => {
      prompts.push(input)
      throw new Error('turn-exploded')
    },
    getTerseMode: () => 'off',
    getSessionId: () => 'session-a',
    getContextStats: () => ({ estimatedTokens: 0, contextWindowTokens: 100 }),
    listTaskSummaries: () => [],
    getGoal: () => null,
    setEventSink: noop,
    consumeStartupNotices: () => [],
    setAskUser: noop,
    setAskToolUser: noop,
    setNotifyDeny: noop,
    setNotifyPolicy: noop,
    setPermissionMode: noop,
  } as unknown as LiveCli
  const app = render(<Tui cli={cli} registry={new CommandRegistry()} cwd="/unused" model="m" mode="prompt" />)
  try {
    await tick()
    app.stdin.write('hello')
    await tick()
    app.stdin.write('\r')
    await tick()
    expect(prompts).toEqual(['hello'])
    expect(Bun.stripANSI(app.lastFrame() ?? '')).toContain('turn-exploded')
  } finally {
    app.unmount()
    for (const spy of spies) spy.mockRestore()
  }
})
