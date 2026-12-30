import { describe, expect, test } from 'bun:test'
import {
  compact,
  compactWithSummary,
  estimateMessagesTokens,
  shouldCompact,
  type CompactionInput,
} from '../src/runtime/compaction'
import type { ChatMessage } from '../src/runtime/provider'
import { budgetToolOutput } from '../src/runtime/tool-output-budget'

function msgs(count: number, prefix = 'msg'): ChatMessage[] {
  return Array.from({ length: count }, (_, i) => ({
    role: 'user' as const,
    content: `${prefix}-${i} ${'x'.repeat(100)}`,
  }))
}

describe('shouldCompact', () => {
  test('returns false when under threshold', () => {
    expect(shouldCompact(msgs(2), 10000, 0.7)).toBe(false)
  })

  test('returns true when at threshold', () => {
    const charCounter = (t: string): number => t.length
    const messages = msgs(20)
    const used = messages.reduce((s, m) => s + charCounter(m.content) + 4, 0)
    expect(shouldCompact(messages, used, 0.5, charCounter)).toBe(true)
  })

  test('counts serialized tool-call arguments so heavy tool turns trigger compaction', () => {
    const charCounter = (t: string): number => t.length
    const bigArg = 'a'.repeat(4000)
    const withCall: ChatMessage[] = [
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc1', name: 'write_file', input: { path: 'a.ts', content: bigArg } }],
      },
    ]
    const withoutCall: ChatMessage[] = [{ role: 'assistant', content: '' }]
    expect(estimateMessagesTokens(withCall, charCounter)).toBeGreaterThan(
      estimateMessagesTokens(withoutCall, charCounter) + bigArg.length,
    )
    expect(shouldCompact(withCall, 1200, 0.7)).toBe(true)
    expect(shouldCompact(withoutCall, 1200, 0.7)).toBe(false)
  })

  test('counts attached images at a fixed per-image estimate', () => {
    const image = { data: 'A'.repeat(100), mediaType: 'image/png' }
    const one: ChatMessage[] = [{ role: 'tool', content: '', images: [image] }]
    const two: ChatMessage[] = [{ role: 'tool', content: '', images: [image, image] }]
    const plain: ChatMessage[] = [{ role: 'tool', content: '' }]
    expect(estimateMessagesTokens(one)).toBeGreaterThanOrEqual(estimateMessagesTokens(plain) + 500)
    expect(estimateMessagesTokens(two) - estimateMessagesTokens(one)).toBeGreaterThanOrEqual(500)
  })
})

describe('compact', () => {
  test('no-op when messages fit in keepRecent', () => {
    const messages = msgs(3)
    const r = compact({ messages, contextWindowTokens: 10000, thresholdRatio: 0.7, keepRecent: 5 })
    expect(r.compacted).toBe(false)
    expect(r.messages).toEqual(messages)
  })

  test('drops old messages and keeps recent', () => {
    const messages = msgs(10)
    const r = compact({ messages, contextWindowTokens: 10000, thresholdRatio: 0.7, keepRecent: 3 })
    expect(r.compacted).toBe(true)
    expect(r.droppedCount).toBe(7)
    expect(r.messages).toHaveLength(4) // 1 summary + 3 recent
    expect(r.messages[0]!.content).toContain('context-compacted')
    expect(r.messages[1]!.content).toContain('msg-7')
    expect(r.messages[3]!.content).toContain('msg-9')
  })

  test('pair-safe boundary: retained window never opens on orphaned tool results', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: `start ${'x'.repeat(100)}` },
      { role: 'user', content: `context ${'x'.repeat(100)}` },
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'read', input: {} }] },
      { role: 'tool', content: 'result 1', toolCallId: 'tc1' },
      { role: 'tool', content: 'result 2', toolCallId: 'tc2' },
      { role: 'user', content: 'final' },
    ]
    // keepRecent 3 would naively slice at index 3 — right on the tool results,
    // orphaning them from their assistant tool-call turn.
    const r = compact({ messages, contextWindowTokens: 10, thresholdRatio: 0.1, keepRecent: 3 })
    expect(r.compacted).toBe(true)
    expect(r.messages[0]!.content).toContain('context-compacted')
    expect(r.messages[1]!.role).toBe('assistant')
    expect(r.messages[1]!.toolCalls?.[0]?.id).toBe('tc1')
    expect(r.messages[2]!.role).toBe('tool')
    expect(r.droppedCount).toBe(2)
  })

  test('pair-safe boundary: no compaction when walking back reaches the start', () => {
    const messages: ChatMessage[] = [
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'read', input: {} }] },
      { role: 'tool', content: 'result 1', toolCallId: 'tc1' },
      { role: 'tool', content: 'result 2', toolCallId: 'tc2' },
    ]
    const r = compact({ messages, contextWindowTokens: 10, thresholdRatio: 0.1, keepRecent: 1 })
    expect(r.compacted).toBe(false)
    expect(r.messages).toEqual(messages)
  })

  test('summary captures tool call IDs', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'do it' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'read', input: {} }] },
      { role: 'tool', content: 'ok', toolCallId: 'tc1' },
      { role: 'user', content: 'more' },
    ]
    const r = compact({ messages, contextWindowTokens: 10, thresholdRatio: 0.1, keepRecent: 1 })
    expect(r.summary).toContain('tc1')
  })

  test('trims oversized tool bodies in place when walkback reaches dropIndex 0', () => {
    const huge = 'x'.repeat(50_000)
    const messages: ChatMessage[] = [
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'bash', input: { command: 'test' } }] },
      { role: 'tool', content: huge, toolCallId: 'tc1' },
    ]
    const r = compact({ messages, contextWindowTokens: 1000, thresholdRatio: 0.7, keepRecent: 1 })
    expect(r.compacted).toBe(true)
    expect(r.messages).toHaveLength(2)
    expect(r.messages[0]).toMatchObject({ role: 'assistant' })
    expect(r.messages[1]!.role).toBe('tool')
    expect(r.messages[1]!.toolCallId).toBe('tc1')
    expect(r.messages[1]!.content.length).toBeLessThan(5000)
    expect(r.messages[1]!.content).toContain('context-compacted')
    expect(r.tokensSaved).toBeGreaterThan(1000)
  })
})

describe('stale tool results', () => {
  function history(): CompactionInput {
    const messages: ChatMessage[] = [{ role: 'user', content: 'fix the build' }]
    function add(name: string, input: unknown, content: string) {
      const id = String(messages.length)
      messages.push(
        { role: 'assistant', content: '', toolCalls: [{ id, name, input }] },
        { role: 'tool', toolCallId: id, content },
      )
    }
    add(
      'bash',
      { command: 'make check' },
      `exit code 2\nHEAD\n${'x'.repeat(6000)}\nImportError: missing lib\n${'y'.repeat(6000)}\nTAIL`,
    )
    add(
      'pty',
      { action: 'write', input: 'run tests' },
      `starting\n${'x'.repeat(3000)}\n[pty main idle exit=3 cwd=/tmp]`,
    )
    add('grep_search', { pattern: 'TODO' }, 'a'.repeat(1201))
    add('read_file', { path: 'small' }, 'b'.repeat(1200))
    for (let i = 0; i < 8; i++) add('read_file', { path: `file-${i}` }, 'c'.repeat(1300))
    return { messages, keepRecent: 3, estimator: (s) => s.length, contextWindowTokens: 24000, thresholdRatio: 0.8 }
  }

  function stub(name: string, content: string) {
    const input = history()
    input.messages[1]!.toolCalls = [{ id: '1', name, input: {} }]
    input.messages[2]!.content = content
    const result = compact(input)
    expect(result.droppedCount).toBe(0)
    return result.messages[2]!.content
  }

  const padding = 'x'.repeat(10000)

  test('keeps an entire emoji at the 140-codepoint diagnostic boundary', () => {
    const line = `Error:${'a'.repeat(138)}🚀`
    const masked = stub('bash', `${padding}\n${line}more\n${padding}`)
    expect(masked).toContain(line)
    expect(masked).toBe(new TextDecoder().decode(new TextEncoder().encode(masked)))
  })

  test('preserves the recovery path and original size of a previously budgeted output', () => {
    const path = '/tmp/run 1/tool-results/build.txt'
    const original = 'a'.repeat(30000)
    const budgeted = budgetToolOutput(original, 24000, path)
    const masked = stub('bash', budgeted.content)
    expect(masked).toContain(`next_step: read_file(offset, limit) on ${path}`)
    expect(masked).toContain(`, ${original.length} chars]`)
  })

  test('only promotes exit statuses from the corresponding tool format', () => {
    const script = `${padding}\nexit 1\nexit code 2\n[pty main idle exit=3 cwd=/tmp]\n${padding}`
    expect(stub('read_file', script)).not.toContain('exit')
    expect(stub('bash', script)).not.toContain('exit')
    expect(stub('pty', `${padding}\nexit 1\n${padding}\n[pty main idle exit=3 cwd=/${padding}]`)).toContain('exit=3')
  })

  test('preserves the pty exit status before an rlm context handle', () => {
    const cwd = '/workspace/' + 'project/'.repeat(50)
    const note = '[context_handle ctx_1] 10000 chars; use context_read/context_search'
    const masked = stub('pty', `${padding}\n[pty main idle exit=1 cwd=${cwd}]\n\n${note}`)
    expect(masked).toContain('exit=1')
  })

  for (const marker of ['panicked at', 'Traceback', 'Segmentation fault']) {
    test(`keeps a buried ${marker} diagnostic`, () => {
      expect(stub('bash', `${padding}\n${marker}: detail\n${padding}`)).toContain(`${marker}: detail`)
    })
  }

  test('summarizes once instead of repeatedly masking near the threshold', () => {
    const input: CompactionInput = {
      messages: [],
      contextWindowTokens: 22500,
      thresholdRatio: 0.8,
      keepRecent: 2,
      estimator: (text) => text.length,
    }
    const compactions: number[] = []
    for (let step = 0; step < 16; step++) {
      const id = String(step)
      input.messages.push(
        { role: 'assistant', content: '', toolCalls: [{ id, name: 'bash', input: {} }] },
        { role: 'tool', toolCallId: id, content: 'x'.repeat(2000) },
      )
      if (!shouldCompact(input.messages, input.contextWindowTokens, input.thresholdRatio, input.estimator)) continue
      const result = compact(input)
      compactions.push(result.droppedCount)
      input.messages = result.messages
    }
    expect(compactions).toEqual([16])
  })

  test('deterministic summaries retain the original tool excerpt when masking is insufficient', async () => {
    const input = { ...history(), contextWindowTokens: 12500 }
    const excerpt = 'grep_search[5]: ' + 'a'.repeat(160)
    expect(compact(input).summary).toContain(excerpt)
    expect((await compactWithSummary(input, async () => '')).summary).toContain(excerpt)
  })

  test('masks only stale oversized bodies, retaining status, provenance, pairs and exact savings', async () => {
    const input = history()
    const original = structuredClone(input.messages)
    const result = await compactWithSummary(input, async () => 'unexpected summary')
    expect(result.compacted).toBe(true)
    expect(result.droppedCount).toBe(0)
    expect(input.messages).toEqual(original)
    expect(compact(input)).toEqual(result)
    const { messages } = result
    const bash = messages[2]!.content
    for (const detail of [
      'make check',
      'exit code 2',
      'HEAD',
      'ImportError: missing lib',
      'TAIL',
      `${original[2]!.content.length} chars`,
    ]) {
      expect(bash).toContain(detail)
    }
    expect(messages[4]!.content).toContain('run tests')
    expect(messages[4]!.content).toContain('exit=3')
    expect(messages[6]!.content).toContain('TODO')
    for (const [i, message] of messages.entries()) {
      if ([2, 4, 6].includes(i)) {
        expect(message).toEqual({ ...original[i], content: expect.any(String) })
        expect(message.content.length).toBeLessThan(1200)
      } else expect(message).toEqual(original[i]!)
    }
    const after = estimateMessagesTokens(messages, input.estimator)
    expect(after).toBeLessThan(input.contextWindowTokens * input.thresholdRatio * 0.8)
    expect(result.tokensSaved).toBe(estimateMessagesTokens(original, input.estimator) - after)
  })

  test('honors a larger pair-safe retention window at the exact threshold', () => {
    const input = history()
    const used = estimateMessagesTokens(input.messages, input.estimator)
    const result = compact({ ...input, contextWindowTokens: used, thresholdRatio: 1, keepRecent: 19 })
    expect(result.droppedCount).toBe(0)
    expect(result.messages[4]!.content).toContain('run tests')
    expect(result.messages.slice(5)).toEqual(input.messages.slice(5))
  })

  test('summarizes once when recent results alone exceed the configured budget', async () => {
    const input = { ...history(), contextWindowTokens: 12500 }
    const digests: string[] = []
    const result = await compactWithSummary(input, async (digest) => {
      digests.push(digest)
      return 'build failed'
    })
    expect(digests).toHaveLength(1)
    expect(digests[0]).toContain('ImportError: missing lib')
    expect(result.summary).toBe('build failed')
    expect(result.messages.slice(1)).toEqual(input.messages.slice(-4))
    expect(result.droppedCount).toBe(input.messages.length - 4)
    expect(result.tokensSaved).toBe(
      estimateMessagesTokens(input.messages, input.estimator) -
        estimateMessagesTokens(result.messages, input.estimator),
    )
  })
})

describe('compactWithSummary', () => {
  const input = (messages: ChatMessage[], keepRecent = 3): CompactionInput => ({
    messages,
    contextWindowTokens: 10000,
    thresholdRatio: 0.7,
    keepRecent,
  })

  test('no-op when messages fit in keepRecent', async () => {
    const messages = msgs(3)
    const r = await compactWithSummary(input(messages, 5))
    expect(r.compacted).toBe(false)
    expect(r.messages).toEqual(messages)
  })

  test('without a summarizer, matches the deterministic compact() exactly', async () => {
    const messages = msgs(10)
    const withLlm = await compactWithSummary(input(messages))
    const deterministic = compact(input(messages))
    expect(withLlm).toEqual(deterministic)
  })

  test('embeds the LLM summary and keeps the live zone byte-identical and in order', async () => {
    const messages = msgs(10)
    const summarizer = async (): Promise<string> => 'LLM digest of earlier turns'
    const r = await compactWithSummary(input(messages, 2), summarizer)

    expect(r.compacted).toBe(true)
    expect(r.droppedCount).toBe(8)
    expect(r.messages[0]!.content).toContain('context-compacted')
    expect(r.messages[0]!.content).toContain('LLM digest of earlier turns')
    // Live zone: the retained recent messages must be unchanged and ordered.
    expect(r.messages.slice(1)).toEqual(messages.slice(8))
    expect(r.summary).toBe('LLM digest of earlier turns')
  })

  test('falls back to the deterministic summary when the summarizer throws', async () => {
    const messages = msgs(6)
    const summarizer = async (): Promise<string> => {
      throw new Error('provider down')
    }
    const r = await compactWithSummary(input(messages, 2), summarizer)
    const deterministic = compact(input(messages, 2))
    expect(r.summary).toBe(deterministic.summary)
    expect(r.compacted).toBe(true)
  })

  test('falls back to the deterministic summary when the summarizer returns blank', async () => {
    const messages = msgs(6)
    const r = await compactWithSummary(input(messages, 2), async () => '   ')
    const deterministic = compact(input(messages, 2))
    expect(r.summary).toBe(deterministic.summary)
  })

  test('bounds an oversized LLM summary', async () => {
    const messages = msgs(6)
    const huge = 'z'.repeat(10000)
    const r = await compactWithSummary(input(messages, 2), async () => huge)
    expect(r.summary.length).toBeLessThanOrEqual(2001)
    expect(r.summary).not.toBe(huge)
  })

  test('digest keeps the head goal and the newest dropped turns instead of truncating forward', async () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: `GOAL-HEAD ${'g'.repeat(500)}` },
      ...Array.from({ length: 40 }, (_, i) => ({
        role: 'user' as const,
        content: `filler-${i} ${'x'.repeat(400)}`,
      })),
      { role: 'assistant', content: `LATEST-DISCOVERY ${'z'.repeat(100)}` },
      { role: 'user', content: 'KEEP-RECENT' },
    ]
    let digest = ''
    const r = await compactWithSummary(
      { messages, contextWindowTokens: 100000, thresholdRatio: 0.7, keepRecent: 1 },
      async (d) => {
        digest = d
        return 'summary'
      },
    )
    expect(r.compacted).toBe(true)
    expect(digest).toContain('GOAL-HEAD')
    expect(digest).toContain('LATEST-DISCOVERY')
    expect(digest.length).toBeLessThanOrEqual(6000)
  })
})
