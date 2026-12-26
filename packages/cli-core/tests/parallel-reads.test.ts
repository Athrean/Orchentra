import { describe, expect, test } from 'bun:test'
import { createEnforcer } from '../src/permissions/enforcer'
import { ConversationRuntime, type ConversationDeps } from '../src/runtime/conversation'
import type { RuntimeEvent, ToolCall } from '../src/runtime/events'
import { HookRunner } from '../src/runtime/hooks'
import type { ChatMessage } from '../src/runtime/provider'
import { buildSystemPrompt } from '../src/runtime/system-prompt'
import { normalizeToolScheduling, type ToolRegistry } from '../src/runtime/tools'
import { scriptedProvider } from './support/provider'

const PURE = { pure: true, idempotent: true, concurrencySafe: true, resourceClass: 'filesystem' as const }

interface Harness {
  tools: ToolRegistry
  /** `start:<id>` and `end:<id>` in the order they really happened. */
  log: string[]
  peak: () => number
}

/** `read_*` tools are declared parallel-safe; everything else keeps the serial default. */
function harness(delayMs: (id: string) => number = () => 10): Harness {
  const log: string[] = []
  let running = 0
  let peak = 0
  return {
    log,
    peak: () => peak,
    tools: {
      list: () => [],
      has: () => true,
      register: () => {},
      scheduling: (name) => normalizeToolScheduling(name.startsWith('read_') ? PURE : undefined),
      execute: async (_name, args) => {
        const { id } = args as { id: string }
        log.push(`start:${id}`)
        peak = Math.max(peak, ++running)
        await Bun.sleep(delayMs(id))
        running--
        log.push(`end:${id}`)
        if (id.startsWith('bad')) throw new Error(`failed ${id}`)
        return { content: `result ${id}`, isError: false }
      },
    },
  }
}

const call = (id: string, name = 'read_file'): ToolCall => ({ id, name, input: { id } })

function createRuntime(
  tools: ToolRegistry,
  calls: ToolCall[],
  deps: Partial<ConversationDeps> = {},
): ConversationRuntime {
  return new ConversationRuntime(
    {
      model: 'test',
      maxOutputTokens: 1024,
      contextWindowTokens: 100_000,
      compactionThreshold: 0.7,
      keepRecentOnCompact: 4,
      budget: { maxSteps: 10, maxTokens: 100_000 },
      sessionId: 'parallel-reads',
      cwd: '/tmp',
    },
    {
      provider: scriptedProvider([
        [...calls.map((c) => ({ kind: 'tool-use' as const, call: c })), { kind: 'finish', stopReason: 'tool_use' }],
        [{ kind: 'finish', stopReason: 'end_turn' }],
      ]),
      tools,
      systemPrompt: buildSystemPrompt({ staticParts: ['sys'], dynamicParts: [] }),
      persistToolOutput: async () => {},
      traceSink: { append: () => {}, finalize: () => {} },
      ...deps,
    },
  )
}

async function runTurn(
  tools: ToolRegistry,
  calls: ToolCall[],
  deps: Partial<ConversationDeps> = {},
): Promise<{ events: RuntimeEvent[]; messages: ChatMessage[]; elapsedMs: number }> {
  const runtime = createRuntime(tools, calls, deps)
  const events: RuntimeEvent[] = []
  const startedAt = performance.now()
  for await (const event of runtime.run({ userMessage: 'go' })) events.push(event)
  return { events, messages: runtime.getFinalMessages(), elapsedMs: performance.now() - startedAt }
}

const resultIds = (events: RuntimeEvent[]): string[] =>
  events.flatMap((event) => (event.kind === 'tool_result' ? [event.result.id] : []))

const serialLog = (ids: string[]): string[] => ids.flatMap((id) => [`start:${id}`, `end:${id}`])

describe('parallel read-only tool calls', () => {
  test('three 80ms reads overlap, and results keep call order when the first is slowest', async () => {
    const h = harness((id) => (id === '0' ? 80 : id === '1' ? 70 : 60))
    const slow = harness(() => 80)

    const timed = await runTurn(slow.tools, [call('0'), call('1'), call('2')])
    expect(timed.elapsedMs).toBeLessThan(180)
    expect(slow.peak()).toBe(3)

    const { events, messages } = await runTurn(h.tools, [call('0'), call('1'), call('2')])
    expect(h.log.slice(3)).toEqual(['end:2', 'end:1', 'end:0'])
    expect(resultIds(events)).toEqual(['0', '1', '2'])
    expect(messages.flatMap((m) => (m.role === 'tool' ? [[m.toolCallId, m.content]] : []))).toEqual([
      ['0', 'result 0'],
      ['1', 'result 1'],
      ['2', 'result 2'],
    ])
  })

  test('the event sequence is identical to a serial run', async () => {
    const calls = [call('0'), call('bad-1'), call('2')]
    const shape = (events: RuntimeEvent[]): unknown[] =>
      events.map((e) =>
        e.kind === 'span_start'
          ? [e.kind, e.name, e.attributes?.tool_call_id]
          : e.kind === 'span_end'
            ? [e.kind, e.status, e.attributes?.tool_call_id]
            : e.kind === 'tool_result'
              ? [e.kind, e.result]
              : e.kind,
      )
    const parallel = harness()
    const serial = harness()
    serial.tools.scheduling = undefined

    const parallelRun = await runTurn(parallel.tools, calls)
    const serialRun = await runTurn(serial.tools, calls)

    expect(parallel.peak()).toBe(3)
    expect(serial.peak()).toBe(1)
    expect(shape(parallelRun.events)).toEqual(shape(serialRun.events))
    expect(parallelRun.messages).toEqual(serialRun.messages)
  })

  test('spans report when each overlapping call really ran', async () => {
    const h = harness(() => 80)
    const { events } = await runTurn(h.tools, [call('0'), call('1'), call('2')])
    const starts = new Map<string, number>()
    const durations: number[] = []
    for (const event of events) {
      if (event.kind === 'span_start' && event.name === 'tool_call') {
        starts.set(event.spanId, Date.parse(event.startedAt))
      } else if (event.kind === 'span_end' && starts.has(event.spanId)) {
        durations.push(Date.parse(event.endedAt) - starts.get(event.spanId)!)
      }
    }
    expect(durations).toHaveLength(3)
    for (const duration of durations) expect(duration).toBeGreaterThanOrEqual(70)
  })

  test('a mutating call is a barrier between batches', async () => {
    const h = harness()
    const calls = [call('0'), call('1'), call('w', 'write_file'), call('3'), call('4')]
    const { events } = await runTurn(h.tools, calls)

    expect(h.log.slice(0, 2)).toEqual(['start:0', 'start:1'])
    expect(h.log.slice(2, 4).sort()).toEqual(['end:0', 'end:1'])
    expect(h.log.slice(4, 8)).toEqual(['start:w', 'end:w', 'start:3', 'start:4'])
    expect(resultIds(events)).toEqual(['0', '1', 'w', '3', '4'])
  })

  test('at most four calls run at once', async () => {
    const h = harness()
    const ids = Array.from({ length: 10 }, (_, i) => String(i))
    const { events } = await runTurn(
      h.tools,
      ids.map((id) => call(id)),
    )
    expect(h.peak()).toBe(4)
    expect(resultIds(events)).toEqual(ids)
  })

  test('tools without scheduling facts, or in the context store, stay serial', async () => {
    const undeclared = harness()
    undeclared.tools.scheduling = undefined
    await runTurn(undeclared.tools, [call('0'), call('1')])
    expect(undeclared.log).toEqual(serialLog(['0', '1']))

    const context = harness()
    context.tools.scheduling = () => normalizeToolScheduling({ ...PURE, resourceClass: 'context' })
    await runTurn(context.tools, [call('0'), call('1')])
    expect(context.log).toEqual(serialLog(['0', '1']))
  })

  test('a tool hook keeps the calls serial', async () => {
    const h = harness()
    const hookRunner = new HookRunner({ preToolUse: ['true'], postToolUse: [], postToolUseFailure: [] })
    await runTurn(h.tools, [call('0'), call('1')], { hookRunner })
    expect(h.log).toEqual(serialLog(['0', '1']))
  })

  test('a call that needs approval runs alone, after the reads before it', async () => {
    const h = harness()
    const notices: string[] = []
    const { events } = await runTurn(h.tools, [call('0'), call('1'), call('ask'), call('3'), call('4')], {
      enforcer: createEnforcer(),
      permissionMode: 'workspace-write',
      enforcerPolicy: (c) =>
        c.id === 'ask'
          ? { kind: 'ask', rule: { tool: c.name, pattern: 'secret', decision: 'ask' } }
          : { kind: 'no-match' },
      enforcerNotifyPolicy: async ({ kind }) => void notices.push(kind),
      enforcerAskUser: async () => {
        h.log.push('prompt')
        return 'allow-once'
      },
    })

    expect(h.log.slice(2, 4).sort()).toEqual(['end:0', 'end:1'])
    expect(h.log.slice(4, 9)).toEqual(['prompt', 'start:ask', 'end:ask', 'start:3', 'start:4'])
    // Looking ahead must not prompt or notify a second time.
    expect(h.log.filter((entry) => entry === 'prompt')).toHaveLength(1)
    expect(notices).toEqual(['ask'])
    expect(resultIds(events)).toEqual(['0', '1', 'ask', '3', '4'])
  })

  test('a denied call never runs and keeps its place', async () => {
    const h = harness()
    const { events } = await runTurn(h.tools, [call('0'), call('no'), call('2')], {
      enforcer: createEnforcer(),
      permissionMode: 'workspace-write',
      enforcerPolicy: (c) =>
        c.id === 'no'
          ? { kind: 'deny', rule: { tool: c.name, pattern: 'secret', decision: 'deny' } }
          : { kind: 'no-match' },
      enforcerAskUser: async () => 'deny',
    })
    expect(h.log).toEqual(serialLog(['0', '2']))
    expect(resultIds(events)).toEqual(['0', 'no', '2'])
  })

  test('the loop detector stops a batch at the same call as a serial run', async () => {
    const h = harness()
    const repeated = Array.from({ length: 8 }, (_, i) => ({ ...call(String(i)), input: { id: 'same' } }))
    const { events } = await runTurn(h.tools, repeated)
    // The sixth identical call trips the detector, so only five run.
    expect(h.log.filter((entry) => entry === 'start:same')).toHaveLength(5)
    expect(resultIds(events)).toEqual(['0', '1', '2', '3', '4', '5', '6', '7'])
    expect(events.at(-1)).toMatchObject({ kind: 'done', reason: 'loop_detected' })
  })
})

describe('parallel reads stop cleanly', () => {
  const six = Array.from({ length: 6 }, (_, i) => call(String(i)))
  const started = (log: string[]): string[] => log.filter((e) => e.startsWith('start:')).map((e) => e.slice(6))

  test('an abort mid-batch starts nothing more, and every call still gets a result', async () => {
    const controller = new AbortController()
    const h = harness((id) => {
      // The fourth call fills the last slot; the rest are queued behind it.
      if (id === '3') controller.abort()
      return 10
    })
    const { events, messages } = await runTurn(h.tools, [...six, call('w', 'write_file')], {
      signal: controller.signal,
    })

    expect(started(h.log)).toEqual(['0', '1', '2', '3'])
    expect(resultIds(events)).toEqual(['0', '1', '2', '3', '4', '5', 'w'])
    expect(messages.filter((m) => m.role === 'tool')).toHaveLength(7)
    expect(events.at(-1)).toMatchObject({ kind: 'done', reason: 'aborted' })
  })

  test('closing the iterator drains running calls and drops queued ones', async () => {
    const h = harness(() => 20)
    for await (const event of createRuntime(h.tools, six).run({ userMessage: 'go' })) {
      if (event.kind === 'span_start' && event.name === 'tool_call') break
    }
    const atClose = [...h.log]
    expect(atClose.filter((e) => e.startsWith('end:'))).toHaveLength(started(atClose).length)

    await Bun.sleep(60)
    expect(h.log).toEqual(atClose)
    expect(started(h.log)).not.toContain('4')
  })

  test('a call that throws out of the runtime drops the queued ones', async () => {
    const h = harness((id) => (id === '1' ? 1 : 30))
    const checks = new Map<string, number>()
    // The preflight passes; the real check of call 1 blows up while call 0 is still running.
    const run = runTurn(h.tools, six, {
      enforcer: createEnforcer(),
      permissionMode: 'workspace-write',
      enforcerAskUser: async () => 'deny',
      enforcerPolicy: (c) => {
        checks.set(c.id, (checks.get(c.id) ?? 0) + 1)
        if (c.id === '1' && checks.get(c.id) === 2) throw new Error('policy broke')
        return { kind: 'no-match' }
      },
    })

    await expect(run).rejects.toThrow('policy broke')
    await Bun.sleep(80)
    expect(started(h.log)).not.toContain('4')
    expect(started(h.log)).not.toContain('5')
    expect(h.log.filter((e) => e.startsWith('end:'))).toHaveLength(started(h.log).length)
  })

  test('input waiting in a session is checked before later reads start', async () => {
    const h = harness()
    h.tools.pendingInput = (_name, args) => ((args as { id: string }).id === 'ask' ? ['secret'] : [])
    await runTurn(h.tools, [call('0'), call('1'), call('ask'), call('3'), call('4')], {
      enforcer: createEnforcer(),
      permissionMode: 'workspace-write',
      enforcerPolicy: (c) =>
        c.pendingInput?.includes('secret')
          ? { kind: 'ask', rule: { tool: c.name, pattern: 'secret', decision: 'ask' } }
          : { kind: 'no-match' },
      enforcerAskUser: async () => {
        h.log.push('prompt')
        await Bun.sleep(20)
        h.log.push('answered')
        return 'allow-once'
      },
    })

    expect(h.log.slice(4, 10)).toEqual(['prompt', 'answered', 'start:ask', 'end:ask', 'start:3', 'start:4'])
  })
})
