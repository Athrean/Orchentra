import { describe, expect, test } from 'bun:test'
import { StatusCommand } from '../src/commands/builtin/status'
import type { CommandContext } from '../src/commands/registry'
import type { SessionControl, SpineSavings, TerseModeUsage, UsageTotals } from '@orchentra/cli-core'
import type { UiOutput } from '../src/commands/ui-output'
import { makeCommandCtx, makeSessionControl } from './support/session'

function makeSession(breakdown?: readonly TerseModeUsage[], savings?: SpineSavings): SessionControl {
  const usage: UsageTotals = {
    inputTokens: 1234,
    outputTokens: 567,
    cacheReadTokens: 99,
    cacheCreationTokens: 12,
  }
  return makeSessionControl({
    getModel: () => 'claude-sonnet-4-20250514',
    setModel: () => 'claude-sonnet-4-20250514',
    getSessionId: () => 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    getTurns: () => 7,
    getUsage: () => usage,
    getTerseBreakdown: breakdown ? () => breakdown : undefined,
    getSavings: savings ? () => savings : undefined,
    getTerseMode: () => 'full',
  })
}

function makeCtx(
  breakdown?: readonly TerseModeUsage[],
  savings?: SpineSavings,
): { ctx: CommandContext; events: UiOutput[] } {
  return makeCommandCtx(makeSession(breakdown, savings))
}

describe('StatusCommand', () => {
  test('emits a tabbed card with Status active by default and sectionsByTab populated', async () => {
    const { ctx, events } = makeCtx()
    await new StatusCommand().execute([], ctx)

    expect(events).toHaveLength(1)
    const ev = events[0]
    if (ev.kind !== 'card') throw new Error('expected card')
    expect(ev.tabs?.items).toEqual(['Status', 'Config', 'Usage', 'Stats'])
    expect(ev.tabs?.active).toBe(0)
    expect(ev.sectionsByTab).toBeDefined()
    expect(ev.sectionsByTab?.length).toBe(4)
  })

  test.each([
    ['config', 1],
    ['usage', 2],
    ['stats', 3],
  ])('arg %s selects tab index %d', async (arg, idx) => {
    const { ctx, events } = makeCtx()
    await new StatusCommand().execute([arg], ctx)
    const ev = events[0]
    if (ev.kind !== 'card') throw new Error('expected card')
    expect(ev.tabs?.active).toBe(idx)
  })

  test('Status tab includes session id, cwd, model, permission mode', async () => {
    const { ctx, events } = makeCtx()
    await new StatusCommand().execute([], ctx)
    const ev = events[0]
    if (ev.kind !== 'card') throw new Error('expected card')
    const keys = ev.sectionsByTab![0].flatMap((s) => s.rows.map((r) => r.key))
    expect(keys).toContain('Session ID')
    expect(keys).toContain('cwd')
    expect(keys).toContain('Model')
    expect(keys).toContain('Permission mode')
    expect(keys).toContain('Terse mode')
  })

  test('Usage tab reports token columns', async () => {
    const { ctx, events } = makeCtx()
    await new StatusCommand().execute(['usage'], ctx)
    const ev = events[0]
    if (ev.kind !== 'card') throw new Error('expected card')
    const keys = ev.sectionsByTab![2].flatMap((s) => s.rows.map((r) => r.key))
    expect(keys).toContain('Input')
    expect(keys).toContain('Output')
    expect(keys).toContain('Total')
  })

  test('Usage tab shows per-terse-mode output with avg/turn when terse was used', async () => {
    const { ctx, events } = makeCtx([
      { mode: 'off', outputTokens: 1600, turns: 2 },
      { mode: 'full', outputTokens: 400, turns: 1 },
    ])
    await new StatusCommand().execute(['usage'], ctx)
    const ev = events[0]
    if (ev.kind !== 'card') throw new Error('expected card')
    const section = ev.sectionsByTab![2].find((s) => s.title === 'Output by terse mode')
    expect(section).toBeDefined()
    const full = section!.rows.find((r) => r.key === 'full')
    expect(full?.value).toContain('400 out')
    expect(full?.value).toContain('1 turn')
    expect(full?.value).toContain('400/turn')
    const off = section!.rows.find((r) => r.key === 'off')
    expect(off?.value).toContain('800/turn') // 1600 / 2
  })

  test('Usage tab omits terse section when only off mode was used', async () => {
    const { ctx, events } = makeCtx([{ mode: 'off', outputTokens: 1600, turns: 2 }])
    await new StatusCommand().execute(['usage'], ctx)
    const ev = events[0]
    if (ev.kind !== 'card') throw new Error('expected card')
    expect(ev.sectionsByTab![2].some((s) => s.title === 'Output by terse mode')).toBe(false)
  })

  test('Usage tab shows measured spine savings when present', async () => {
    const { ctx, events } = makeCtx(undefined, {
      compactions: 1,
      compactionTokensSaved: 2000,
      toolOutputTrims: 1,
      toolOutputCharsTrimmed: 70000,
    })
    await new StatusCommand().execute(['usage'], ctx)
    const ev = events[0]
    if (ev.kind !== 'card') throw new Error('expected card')
    const section = ev.sectionsByTab![2].find((s) => s.title === 'Measured spine savings')
    expect(section).toBeDefined()
    expect(JSON.stringify(section)).toContain('2,000 tokens saved')
    expect(JSON.stringify(section)).toContain('70,000 chars trimmed')
  })
})

test('subscription status reports the active provider and measured limits without estimated charges', async () => {
  const { ctx, events } = makeCtx()
  ctx.session.getProviderName = () => 'openai'
  ctx.session.getSubscriptionUsage = () => ({ fiveHour: { remainingPercent: 42, expiresAtMs: Date.now() + 60000 } })
  await new StatusCommand().execute(['usage'], ctx)
  const card = events[0]
  if (card.kind !== 'card') throw Error('missing status card')
  expect(card.sections[0].rows).toEqual([
    { key: '5h', value: '42% left' },
    { key: 'Weekly', value: 'unknown' },
  ])
  expect(JSON.stringify(card.sectionsByTab)).not.toContain('Estimated cost')
  expect(JSON.stringify(card.sectionsByTab)).toContain('openai')
})
