import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  profileFor,
  type Provider,
  type ProviderRequest,
  type ProviderStreamEvent,
  type ToolRegistry,
} from '@orchentra/cli-core'
import { ModelCommand } from '../src/commands/builtin/model'
import { CommandRegistry } from '../src/commands/registry'
import { LiveCli, type ModelResolver } from '../src/live-cli'
import { vendorOf } from '../src/live-cli-session'
import * as sessionConfig from '../src/session-config'
import { DEFAULT_STATUSLINE_CONFIG } from '../src/statusline'
import { ActiveFlowHost } from '../src/tui/app/ActiveFlowHost'
import type { ActiveFlowState, TuiAction } from '../src/tui/types'
import { sharedState } from './support/provider'
import { makeCommandCtx } from './support/session'

const CLAUDE = 'claude-sonnet-5'
const GPT = 'gpt-5.5'
const TEXT_ONLY = 'go/glm-5'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

interface TestSession {
  cli: LiveCli
  resolvedModels: string[]
  takeScreenshot(): Promise<void>
  /** Runs `/model <args>` and returns the note it printed. */
  switchTo(...args: string[]): Promise<string>
  /** Runs a turn and returns what the provider received. */
  nextRequest(): Promise<{ images: number; text: string }>
}

/** A session on `model`, with one screenshot in history unless `withImage` is false. */
async function setup(
  model = CLAUDE,
  withImage = true,
  aliases: Readonly<Record<string, string>> = {},
): Promise<TestSession> {
  const cwd = mkdtempSync(join(tmpdir(), 'orchentra-model-images-'))
  const requests: ProviderRequest[] = []
  const resolvedModels: string[] = []
  let screenshotPending = withImage
  const provider: Provider = {
    async *stream(request): AsyncGenerator<ProviderStreamEvent> {
      requests.push({ ...request, messages: [...request.messages] })
      if (screenshotPending) {
        screenshotPending = false
        yield { kind: 'tool-use', call: { id: `shot-${requests.length}`, name: 'shot', input: {} } }
        yield { kind: 'finish', stopReason: 'tool_use' }
      } else {
        yield { kind: 'finish', stopReason: 'end_turn' }
      }
    },
  }
  const resolveModel: ModelResolver = (raw) => {
    resolvedModels.push(raw)
    const resolved = aliases[raw] ?? raw
    return { model: resolved, provider, providerName: profileFor(resolved).provider }
  }
  const tools: ToolRegistry = {
    list: () => [{ name: 'shot', description: '', inputSchema: { type: 'object' } }],
    has: (name) => name === 'shot',
    execute: async () => ({
      content: 'captured',
      isError: false,
      images: [{ data: 'aGVsbG8=', mediaType: 'image/png' }],
    }),
  }
  const cli = new LiveCli({
    ...resolveModel(model),
    permissionMode: 'danger-full-access',
    resolveModel,
    tools,
    cwd,
    sessionId: 'model-images',
    sharedState: sharedState(),
  })
  cleanups.push(() => {
    cli.closePolicyWatcher()
    rmSync(cwd, { recursive: true, force: true })
  })
  cli.setEventSink(() => {})
  cli.setAskToolUser(async () => 'allow-once')
  await cli.runTurn('first turn')

  const { ctx, events } = makeCommandCtx(cli, cwd)
  return {
    cli,
    resolvedModels,
    async takeScreenshot(): Promise<void> {
      screenshotPending = true
      await cli.runTurn('take a screenshot')
    },
    async switchTo(...args: string[]): Promise<string> {
      await new ModelCommand().execute(args, ctx)
      const event = events.at(-1)
      return event?.kind === 'note' ? event.text : ''
    },
    async nextRequest(): Promise<{ images: number; text: string }> {
      await cli.runTurn('continue')
      const messages = requests.at(-1)!.messages
      return {
        images: messages.flatMap((message) => message.images ?? []).length,
        text: messages.map((message) => message.content).join('\n'),
      }
    },
  }
}

test('a text-only model is refused while history has images', async () => {
  const session = await setup()
  const note = await session.switchTo(TEXT_ONLY)
  expect(note).toContain('not changed')
  expect(note).toContain(`/model ${TEXT_ONLY} --omit-images`)
  expect(session.cli.getModel()).toBe(CLAUDE)
  expect(session.cli.getProviderName()).toBe('anthropic')
  // Confirming the vendor does not make the model accept images.
  expect(await session.switchTo(TEXT_ONLY, '--confirm-cross-vendor')).toContain('not changed')
  expect((await session.nextRequest()).images).toBe(1)
})

test('--omit-images sends a note in place of images and keeps the originals', async () => {
  const session = await setup()
  expect(await session.switchTo(TEXT_ONLY, '--omit-images')).toContain('1 image(s) replaced by a text note')
  expect(session.cli.getModel()).toBe(TEXT_ONLY)
  const omitted = await session.nextRequest()
  expect(omitted.images).toBe(0)
  expect(omitted.text).toContain("captured\n\n[1 image(s) omitted at the user's request")

  // A later screenshot must not strand the text-only model either.
  await session.takeScreenshot()
  expect((await session.nextRequest()).images).toBe(0)

  expect(await session.switchTo(CLAUDE, '--confirm-cross-vendor')).toContain('Switched')
  const restored = await session.nextRequest()
  expect(restored.images).toBe(2)
  expect(restored.text).not.toContain('omitted')
})

test('another vendor is refused until confirmed', async () => {
  const session = await setup()
  const note = await session.switchTo(GPT)
  expect(note).toContain('not changed')
  expect(note).toContain(`/model ${GPT} --confirm-cross-vendor`)
  expect(session.cli.getModel()).toBe(CLAUDE)

  expect(await session.switchTo(GPT, '--confirm-cross-vendor')).toBe(`Switched model to: ${GPT}`)
  expect((await session.nextRequest()).images).toBe(1)
})

test('vendors behind one gateway count as different vendors', async () => {
  const session = await setup('anthropic/claude-sonnet-5')
  expect(await session.switchTo('openai/gpt-5.5')).toContain('openrouter/openai')
  expect(await session.switchTo('~anthropic/claude-opus-5')).toContain('Switched')
})

test('omitted images stay omitted until confirmed, while new ones are sent', async () => {
  const session = await setup()
  await session.switchTo(GPT, '--omit-images')
  expect((await session.nextRequest()).images).toBe(0)
  await session.takeScreenshot()
  expect((await session.nextRequest()).images).toBe(1)

  await session.switchTo(GPT)
  expect((await session.nextRequest()).images).toBe(1)
  expect(await session.switchTo('gpt-5.4-mini')).toContain('not changed')
  expect(session.cli.getModel()).toBe(GPT)

  await session.switchTo('--confirm-cross-vendor')
  expect((await session.nextRequest()).images).toBe(2)
})

test('vendors behind gateways without vendor ids count as different vendors', async () => {
  const gemini = 'antigravity/gemini-3.6-flash-high'
  const claude = 'antigravity/claude-sonnet-4-6'
  const session = await setup(gemini)
  expect(await session.switchTo(claude)).toContain('to antigravity/claude')
  expect(session.cli.getModel()).toBe(gemini)
  expect(await session.switchTo('antigravity/gemini-3.1-pro-low')).toContain('Switched')
  expect(await session.switchTo(claude, '--confirm-cross-vendor')).toContain('Switched')
})

// These gateways have no image-capable models yet, so a switch is refused before vendors are compared.
test.each([
  ['zen', 'zen'],
  ['zen-go', 'go'],
])('%s models are told apart by vendor', (provider, prefix) => {
  const vendor = (model: string): string => vendorOf(provider, `${prefix}/${model}`)
  expect(vendor('kimi-k3')).toBe(vendor('kimi-k2.7-code'))
  expect(vendor('qwen3.8-max')).toBe(vendor('qwen3.5-plus'))
  expect(vendor('kimi-k3')).not.toBe(vendor('minimax-m3'))
})

test('confirming reaches the model that was shown, not an alias of its id', async () => {
  for (const typed of [GPT, 'work']) {
    const session = await setup(CLAUDE, true, { work: GPT, [GPT]: 'antigravity/gemini-3.6-flash-high' })
    expect(await session.switchTo('work')).toContain(`/model ${GPT} --confirm-cross-vendor`)
    await session.switchTo(typed, '--confirm-cross-vendor')
    expect(session.cli.getModel()).toBe(GPT)
    expect(session.cli.getProviderName()).toBe('openai')
  }
})

test('each refused switch keeps its own confirmation', async () => {
  const gemini = 'antigravity/gemini-3.6-flash-high'
  const aliases = { work: GPT, [GPT]: gemini, other: gemini, [gemini]: 'openai/gpt-5.5' }
  // The second refusal is either unrelated, or an alias named like the first destination.
  for (const second of ['other', GPT]) {
    const session = await setup(CLAUDE, true, aliases)
    expect(await session.switchTo('work')).toContain(`/model ${GPT} --confirm-cross-vendor`)
    expect(await session.switchTo(second)).toContain(`/model ${gemini} --confirm-cross-vendor`)

    await session.switchTo(GPT, '--confirm-cross-vendor')
    expect(session.cli.getModel()).toBe(GPT)
    expect(session.cli.getProviderName()).toBe('openai')
    // The other command is still on screen after the first one is used.
    await session.switchTo(gemini, '--confirm-cross-vendor')
    expect(session.cli.getModel()).toBe(gemini)
    expect(session.cli.getProviderName()).toBe('antigravity')
  }
})

test('a refusal and a flag without a name keep the active model even if its id is an alias', async () => {
  const session = await setup('work', true, { work: CLAUDE, [CLAUDE]: GPT })
  session.resolvedModels.length = 0
  expect(await session.switchTo(TEXT_ONLY)).toContain(`still ${CLAUDE}`)
  expect(await session.switchTo('--omit-images')).toContain(`Switched model to: ${CLAUDE}\n`)
  expect(session.cli.getModel()).toBe(CLAUDE)
  expect(session.resolvedModels).toEqual([TEXT_ONLY])
  expect((await session.nextRequest()).images).toBe(0)
})

/** Opens the overlay for `flow` and returns its props and the actions it dispatches. */
function openFlow(cli: LiveCli, flow: ActiveFlowState): { props: unknown; actions: TuiAction[] } {
  const actions: TuiAction[] = []
  const element = ActiveFlowHost({
    cli,
    registry: new CommandRegistry(),
    dispatch: (action) => actions.push(action),
    getState: () => {
      throw new Error('unused')
    },
    flow,
    statuslineConfig: DEFAULT_STATUSLINE_CONFIG,
    setStatuslineConfig: () => {},
    exit: () => {},
  })
  return { props: element!.props, actions }
}

function expectWarning(action: TuiAction | undefined, text: string): void {
  expect(action).toMatchObject({ type: 'transcript/push', row: { kind: 'system', tone: 'warn' } })
  expect(JSON.stringify(action)).toContain(text)
}

test('a blocked picker switch closes with a warning and saves nothing', async () => {
  const session = await setup()
  const saveDefault = spyOn(sessionConfig, 'setDefaultModel').mockImplementation(() => {})
  cleanups.push(() => saveDefault.mockRestore())
  const { props, actions } = openFlow(session.cli, { kind: 'model-picker', current: CLAUDE })
  const { onPick } = props as { onPick(model: string, scope: 'default' | 'session'): void }

  for (const [model, flag] of [
    [TEXT_ONLY, '--omit-images'],
    [GPT, '--confirm-cross-vendor'],
  ] as const) {
    actions.length = 0
    // A throw here would escape through Ink's input handler.
    expect(() => onPick(model, 'default')).not.toThrow()
    expect(actions).toHaveLength(2)
    expect(actions[0]).toEqual({ type: 'flow/end' })
    expectWarning(actions[1], `/model ${model} ${flag}`)
  }
  expect(saveDefault).not.toHaveBeenCalled()
  expect(session.cli.getModel()).toBe(CLAUDE)

  onPick('claude-opus-5', 'default')
  expect(saveDefault).toHaveBeenCalledWith('claude-opus-5')
  expect(actions).toContainEqual({ type: 'model/set', model: 'claude-opus-5' })
})

test('signing in to another vendor warns instead of switching', async () => {
  const session = await setup()
  const { props, actions } = openFlow(session.cli, { kind: 'login-picker' })
  const { onComplete } = props as { onComplete(result: { ok: boolean; message: string; model: string }): void }
  expect(() => onComplete({ ok: true, message: 'signed in', model: GPT })).not.toThrow()
  expectWarning(actions.at(-1), `/model ${GPT} --confirm-cross-vendor`)
  expect(actions.some((action) => action.type === 'model/set')).toBe(false)
  expect(session.cli.getModel()).toBe(CLAUDE)
})

test.each([
  ['clearing', (cli: LiveCli): unknown => cli.clearHistory()],
  ['rewinding', (cli: LiveCli): unknown => cli.rewindTurns(1)],
])('%s away the omitted images ends the omission', async (_name, drop) => {
  const session = await setup()
  await session.switchTo(GPT, '--omit-images')
  await drop(session.cli)
  await session.takeScreenshot()
  const request = await session.nextRequest()
  expect(request.images).toBe(1)
  expect(request.text).not.toContain('omitted')
  // A leftover omission would ask for confirmation within the same vendor.
  expect(await session.switchTo('gpt-5.4-mini')).toBe('Switched model to: gpt-5.4-mini')
})

test('a text-only model keeps omitting later images once the first ones are compacted away', async () => {
  const session = await setup()
  await session.switchTo(TEXT_ONLY, '--omit-images')
  await session.takeScreenshot()
  session.cli.setBudgetControls({ compactionThreshold: 0.000001, keepRecentOnCompact: 3 })
  expect(await session.cli.compactNow()).not.toBeNull()
  session.cli.setBudgetControls({ compactionThreshold: 0.8 })
  const request = await session.nextRequest()
  expect(request.images).toBe(0)
  expect(request.text).toContain('1 image(s) omitted from compacted history')
  expect(request.text.match(/\[1 image\(s\) omitted at the user's request/g)).toHaveLength(1)
})

test('same-vendor switches and image-free sessions need no flag', async () => {
  const withImage = await setup()
  expect(await withImage.switchTo('claude-opus-5')).toBe('Switched model to: claude-opus-5')
  const withoutImage = await setup(CLAUDE, false)
  expect(await withoutImage.switchTo(GPT)).toBe(`Switched model to: ${GPT}`)
  expect(await withoutImage.switchTo(TEXT_ONLY)).toBe(`Switched model to: ${TEXT_ONLY}`)
})
