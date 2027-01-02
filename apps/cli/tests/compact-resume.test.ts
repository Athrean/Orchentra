import { registerDynamicModelLabels } from '../src/model-catalog'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { replaySession, SessionRetrieval, SessionWriter, type ProviderRequest } from '@orchentra/cli-core'
import { DefaultToolRegistry } from '@orchentra/cli-tools'
import { CompactCommand } from '../src/commands/builtin/compact'
import { LiveCli } from '../src/live-cli'
import { scriptedProvider, sharedState } from './support/provider'
import { makeCommandCtx } from './support/session'

async function fixture(cwd: string): Promise<
  {
    cli: LiveCli
    writer: SessionWriter
    requests: ProviderRequest[]
    emitted: string[]
  } & ReturnType<typeof makeCommandCtx>
> {
  const requests: ProviderRequest[] = []
  const provider = scriptedProvider(
    Array.from({ length: 6 }, () => [
      { kind: 'text-delta', delta: 'answer '.repeat(200) },
      { kind: 'finish', stopReason: 'end_turn' },
    ]),
    (request) => requests.push({ ...request, messages: [...request.messages] }),
  )
  const cli = new LiveCli({
    model: 'test',
    provider,
    resolveModel: (model) => ({ model, provider, providerName: 'test' }),
    permissionMode: 'workspace-write',
    tools: new DefaultToolRegistry(),
    cwd,
    sessionId: 'original',
    sharedState: sharedState(),
  })
  const writer = await SessionWriter.open({ rootDir: cwd, id: cli.getSessionId(), meta: { cwd, model: 'test' } })
  cli.setSession(writer)
  cli.setBudgetControls({ keepRecentOnCompact: 2 })
  const emitted: string[] = []
  cli.setEventSink((event) => emitted.push(event.kind))
  return { cli, writer, requests, emitted, ...makeCommandCtx(cli, cwd) }
}

test('idle /compact checkpoints context immediately without a prompt or provider call and survives resume', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'compact-resume-'))
  const { cli, writer, requests, emitted, ctx } = await fixture(dir)
  try {
    await cli.runTurn('first')
    await cli.runTurn('second')
    const before = cli.getContextStats()
    emitted.length = 0
    await new CompactCommand().execute([], ctx)
    expect(requests).toHaveLength(2)
    expect(emitted).toEqual(['compacted', 'context_invalidated'])
    expect(cli.getContextStats().estimatedTokens).toBeLessThan(before.estimatedTokens)
    expect(cli.getSavings().compactions).toBe(1)
    expect(await cli.compactNow()).toBeNull()
    const records = await replaySession(writer.path)
    expect(records.filter((r) => r.event.kind === 'user_message')).toHaveLength(2)
    const original = await new SessionRetrieval(writer.path).reconstructBeforeCompaction(1)
    expect(original).toHaveLength(4)
    expect(original[0]?.content).toBe('first')
    await cli.startNewSession()
    const restored = await cli.resumeSession(writer.path)
    expect(restored.messages).toBe(3)
    expect(cli.getSavings().compactions).toBe(1)
    await cli.runTurn('continue')
    expect(requests[2]?.messages.map((m) => m.content)).toEqual([
      expect.stringContaining('[context-compacted]'),
      'second',
      'answer '.repeat(200),
      'continue',
    ])
    expect((await replaySession(writer.path)).filter((r) => r.event.kind === 'user_message')).toHaveLength(3)
  } finally {
    await cli.persistSession()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('empty, busy and failed commands leave the active session usable and do not queue compaction', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'compact-failure-'))
  const { cli, writer, events, ctx } = await fixture(dir)
  try {
    const command = new CompactCommand()
    await command.execute([], ctx)
    expect(events[0]).toMatchObject({ text: expect.stringContaining('Nothing to compact') })
    const running = cli.runTurn('first')
    await command.execute([], ctx)
    expect(events[1]).toMatchObject({ tone: 'warn', text: expect.stringContaining('active turn') })
    await expect(cli.resumeSession(writer.path)).rejects.toThrow('active turn')
    await running
    await cli.runTurn('second')
    const before = cli.getContextStats()
    const empty = join(dir, 'empty.jsonl')
    writeFileSync(empty, '')
    await expect(cli.resumeSession(empty)).rejects.toThrow('no recoverable history')
    const origAppend = writer.append.bind(writer)
    writer.append = async (): Promise<void> => {
      writer.append = origAppend
      throw new Error('disk full')
    }
    await command.execute([], ctx)
    expect(events[2]).toMatchObject({ tone: 'warn' })
    expect(cli.getContextStats()).toEqual(before)
    await cli.runTurn('third')
    expect(cli.getSavings().compactions).toBe(0)
    expect((await replaySession(writer.path)).filter((r) => r.event.kind === 'user_message')).toHaveLength(3)
  } finally {
    await cli.persistSession()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resume recovers rotated prompts and closes an interrupted tool batch without executing it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'resume-rotation-'))
  const { cli, writer, requests } = await fixture(dir)
  try {
    await writer.append({ kind: 'user_message', content: 'original prompt' })
    for (let i = 0; i < 9; i++) await writer.append({ kind: 'text', delta: 'x'.repeat(32_000) })
    await writer.append({ kind: 'tool_use', call: { id: 'interrupted', name: 'write_file', input: {} } })
    await cli.startNewSession()
    const result = await cli.resumeSession(writer.path)
    expect(result.contextComplete).toBe(true)
    await cli.runTurn('continue')
    const messages = requests[0]!.messages
    expect(messages[0]?.content).toBe('original prompt')
    expect(messages[2]).toMatchObject({
      role: 'tool',
      toolCallId: 'interrupted',
      content: expect.stringContaining('Outcome unknown'),
    })
    expect(messages[3]?.content).toBe('continue')
    expect(requests).toHaveLength(1)
  } finally {
    await cli.persistSession()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('automatic threshold compaction preserves the summary and newest prompt exactly once across resume', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'threshold-resume-'))
  const { cli, writer, requests, emitted } = await fixture(dir)
  try {
    await cli.runTurn('first')
    await cli.runTurn('latest')
    const tokens = cli.getContextStats().estimatedTokens
    registerDynamicModelLabels([{ id: 'test', provider: 'test', label: 'test', contextWindowTokens: tokens }])
    const transitions: boolean[] = []
    cli.setCompactionListener((active) => transitions.push(active))
    await cli.runTurn('trigger threshold')
    expect(transitions).toEqual([true, false])
    cli.setCompactionListener(undefined)
    registerDynamicModelLabels([])
    expect(emitted).toContain('compacted')
    const checkpoint = (await replaySession(writer.path)).find((row) => row.event.kind === 'compacted')?.event
    if (checkpoint?.kind !== 'compacted') throw new Error('missing compaction record')
    expect(checkpoint.retainedMessages?.[0]?.content).toContain('[context-compacted]')
    await cli.startNewSession()
    await cli.resumeSession(writer.path)
    await cli.runTurn('after resume')
    const restored = requests[requests.length - 1]!.messages
    expect(restored[0]?.content).toBe(checkpoint.retainedMessages![0]!.content)
    expect(restored.filter((m) => m.content === 'trigger threshold')).toHaveLength(1)
    expect(restored[restored.length - 1]?.content).toBe('after resume')
  } finally {
    registerDynamicModelLabels([])
    await cli.persistSession()
    rmSync(dir, { recursive: true, force: true })
  }
})
