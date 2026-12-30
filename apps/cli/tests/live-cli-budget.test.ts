import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigLoader, type ProviderStreamEvent } from '@orchentra/cli-core'
import { DefaultToolRegistry } from '@orchentra/cli-tools'
import { LiveCli } from '../src/live-cli'
import { scriptedProvider, sharedState } from './support/provider'

describe('per-turn budget', () => {
  let cwd: string
  const env = ['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'CODEX_HOME']
  const saved = new Map<string, string | undefined>()

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'orchentra-budget-'))
    for (const key of env) {
      saved.set(key, process.env[key])
      process.env[key] = cwd
    }
  })

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(cwd, { recursive: true, force: true })
  })

  function loadBudget(budget: Record<string, unknown>) {
    writeFileSync(join(cwd, 'settings.json'), JSON.stringify({ budget }))
    return new ConfigLoader(cwd, cwd, []).load().featureConfig.budget
  }

  async function runCachedTurn(budget: Record<string, unknown> = {}) {
    const usage = { inputTokens: 20, outputTokens: 10, cacheReadTokens: 25_000, cacheCreationTokens: 0 }
    const calls = Array.from({ length: 10 }, (_, i): ProviderStreamEvent[] => [
      { kind: 'tool-use', call: { id: `call-${i}`, name: 'lookup', input: { index: i } } },
      { kind: 'usage', usage },
      { kind: 'finish', stopReason: 'tool_use' },
    ])
    let requests = 0
    const provider = scriptedProvider(
      [
        ...calls,
        [
          { kind: 'text-delta', delta: 'done' },
          { kind: 'finish', stopReason: 'end_turn' },
        ],
      ],
      () => requests++,
    )
    const tools = new DefaultToolRegistry()
    tools.register({
      name: 'lookup',
      description: 'Read one item',
      level: 'read',
      inputSchema: { type: 'object', properties: { index: { type: 'integer' } } },
      execute: async () => ({ content: 'item', isError: false }),
    })
    const cli = new LiveCli({
      cwd,
      model: 'test',
      provider,
      resolveModel: (model) => ({ model, provider, providerName: 'test' }),
      tools,
      sessionId: 'budget-session',
      sharedState: sharedState(),
      permissionMode: 'workspace-write',
      budgetConfig: loadBudget(budget),
    })
    cli.setEventSink(() => {})
    const { reason } = await cli.runTurn('Read ten items')
    return { reason, requests }
  }

  test('allows 250,000 cached tokens across ten tool steps by default', async () => {
    expect(await runCachedTurn()).toEqual({ reason: 'stop', requests: 11 })
  })

  test('stops at the configured step limit', async () => {
    expect(await runCachedTurn({ maxSteps: 3 })).toEqual({ reason: 'max_steps', requests: 3 })
  })

  test('counts cached tokens against a configured token limit', async () => {
    expect(await runCachedTurn({ maxTokens: 50_000 })).toEqual({ reason: 'budget_exhausted', requests: 2 })
  })

  test('ignores non-positive, fractional and non-numeric limits', () => {
    for (const value of [0, -1, 1.5, '100']) {
      const budget = loadBudget({ maxSteps: value, maxTokens: value })
      expect(budget.maxSteps).toBeUndefined()
      expect(budget.maxTokens).toBeUndefined()
    }
  })
})
