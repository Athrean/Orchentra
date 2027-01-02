import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compact, compactWithSummary, type CompactionInput } from '../../src/runtime/compaction'
import type { RuntimeEvent } from '../../src/runtime/events'
import type { ChatMessage } from '../../src/runtime/provider'
import { SessionWriter } from '../../src/runtime/session'
import { SessionRetrieval } from '../../src/runtime/session-history'
import { FileTraceSink, reconstructTranscript, traceEventsPath, type TraceEvent } from '../../src/runtime/trace'

// Both payloads contain text that matches a secret pattern by chance.
const shot = { mediaType: 'image/png', data: `iVBORw0KGgoAKIA${'A'.repeat(23)}==` }
const pasted = { mediaType: 'image/jpeg', data: `/9j/AIza${'b'.repeat(36)}` }

const events: RuntimeEvent[] = [
  { kind: 'user_message', content: 'look at this', images: [pasted] } as RuntimeEvent,
  { kind: 'tool_use', call: { id: 'shot-1', name: 'browser_screenshot', input: {} } },
  { kind: 'tool_result', result: { id: 'shot-1', content: 'screenshot', isError: false, images: [shot] } },
]

const dirs: string[] = []
const scratch = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'image-recovery-'))
  dirs.push(dir)
  return dir
}
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

const expectImages = (messages: ChatMessage[]): void => {
  expect(messages.find((m) => m.role === 'user')?.images).toEqual([pasted])
  const result = messages.find((m) => m.role === 'tool')
  expect(result?.toolCallId).toBe('shot-1')
  expect(result?.images).toEqual([shot])
}

describe('image recovery', () => {
  test('trace rebuild from disk keeps image attachments byte for byte', async () => {
    const cwd = await scratch()
    const sink = new FileTraceSink(cwd, 'run')
    for (const event of events) await sink.append(event)
    const lines = (await readFile(traceEventsPath(cwd, 'run'), 'utf8')).trim().split('\n')
    expectImages(reconstructTranscript(lines.map((line) => JSON.parse(line) as TraceEvent)))
  })

  test('trace redaction still covers non-image data fields', async () => {
    const cwd = await scratch()
    const sink = new FileTraceSink(cwd, 'run')
    const secret = `AKIA${'A'.repeat(16)}`
    await sink.append({
      kind: 'tool_result',
      result: { id: 'x', content: '', isError: false, data: { mediaType: 'text/plain', data: secret } },
    })
    expect(await readFile(traceEventsPath(cwd, 'run'), 'utf8')).not.toContain(secret)
  })

  test('image-shaped objects outside image attachments are still redacted', async () => {
    const cwd = await scratch()
    const sink = new FileTraceSink(cwd, 'run')
    const secret = `AKIA${'A'.repeat(16)}`
    const lookalike = { mediaType: 'image/png', data: secret }
    await sink.append({ kind: 'tool_use', call: { id: 'x', name: 't', input: { images: [lookalike] } } })
    await sink.append({
      kind: 'tool_result',
      result: { id: 'x', content: '', isError: false, data: { ...lookalike, images: [lookalike] } },
    })
    expect(await readFile(traceEventsPath(cwd, 'run'), 'utf8')).not.toContain(secret)
  })

  test('a transcript snapshot keeps image attachments on disk', async () => {
    const cwd = await scratch()
    const sink = new FileTraceSink(cwd, 'run')
    await sink.append({ kind: 'transcript_snapshot', messages: [{ role: 'user', content: 'a', images: [shot] }] })
    const line = (await readFile(traceEventsPath(cwd, 'run'), 'utf8')).trim()
    expect(reconstructTranscript([JSON.parse(line) as TraceEvent])[0]?.images).toEqual([shot])
  })

  test.each([
    ['a string', 'bad', undefined],
    ['an object', { length: 1 }, undefined],
    ['an empty array', [], undefined],
    ['only malformed entries', [null, 'x', {}, { mediaType: '', data: 'a' }, { mediaType: 'a', data: 1 }], undefined],
    [
      'non-image MIME types',
      ['text/plain', 'image/svg+xml', 'image/png; x'].map((mediaType) => ({ mediaType, data: 'b25l' })),
      undefined,
    ],
    [
      'malformed base64',
      ['!!!', '!!!!', 'b25', 'b2=l', 'b===', 'b25l\n', ''].map((data) => ({ mediaType: 'image/png', data })),
      undefined,
    ],
    ['several images among junk', [shot, null, pasted, { data: 'a' }], [shot, pasted]],
  ])('corrupt JSONL with %s restores only valid images', async (_name, images, expected) => {
    const corrupt = [
      { kind: 'user_message', content: 'u', images },
      { kind: 'tool_result', result: { id: 'x', content: 't', isError: false, images } },
    ] as unknown as RuntimeEvent[]
    const rootDir = await scratch()
    const writer = await SessionWriter.open({ rootDir, meta: { cwd: rootDir, model: 'm' } })
    for (const event of corrupt) await writer.append(event)
    await writer.append({ kind: 'compacted', summary: 's', droppedMessageCount: 2, tokensSaved: 1 })
    await writer.close()
    const snapshot = {
      kind: 'transcript_snapshot',
      messages: [{ role: 'user', content: 'u', images }],
    } as unknown as TraceEvent

    const restored = [
      ...reconstructTranscript(corrupt),
      ...reconstructTranscript([snapshot]),
      ...(await new SessionRetrieval(writer.path).reconstructBeforeCompaction(1)),
    ]

    expect(restored).toHaveLength(5)
    for (const message of restored) {
      expect(message.images).toEqual(expected)
      expect('images' in message).toBe(expected !== undefined)
    }
  })

  test('pre-compaction history keeps image attachments', async () => {
    const rootDir = await scratch()
    const writer = await SessionWriter.open({ rootDir, meta: { cwd: rootDir, model: 'm' } })
    for (const event of events) await writer.append(event)
    await writer.append({ kind: 'compacted', summary: 's', droppedMessageCount: 3, tokensSaved: 1 })
    await writer.close()
    expectImages(await new SessionRetrieval(writer.path).reconstructBeforeCompaction(1))
  })
})

describe('compaction image omission notice', () => {
  const dropped: ChatMessage[] = [
    { role: 'user', content: 'x'.repeat(9000), images: [pasted] },
    { role: 'assistant', content: '', toolCalls: [{ id: 'shot-1', name: 'browser_screenshot', input: {} }] },
    { role: 'tool', toolCallId: 'shot-1', content: 'screenshot saved to /tmp/a b/one.png (12 bytes)', images: [shot] },
  ]
  const retained: ChatMessage[] = [{ role: 'user', content: 'and now', images: [shot] }]
  const input = (messages: ChatMessage[]): CompactionInput => ({
    messages,
    contextWindowTokens: 1_000_000,
    thresholdRatio: 0.9,
    keepRecent: 1,
  })
  const notice = '2 image(s) omitted from compacted history; saved files: /tmp/a b/one.png'

  test('deterministic summary records the count and saved path, retained images stay', () => {
    const result = compact(input([...dropped, ...retained]))
    expect(result.summary).toContain(notice)
    expect(result.messages[0]?.content).toContain(notice)
    expect(result.messages.slice(1)).toEqual(retained)
  })

  test('clipped digest and model summary both carry the notice', async () => {
    let digest = ''
    const result = await compactWithSummary(input([...dropped, ...retained]), async (text) => {
      digest = text
      return 'y'.repeat(5000)
    })
    expect(digest).toContain(notice)
    expect(digest.length).toBeLessThanOrEqual(6000)
    expect(result.summary.endsWith(notice)).toBe(true)
    expect(result.summary.length).toBeLessThanOrEqual(2000)
    expect(result.messages.slice(1)).toEqual(retained)
  })

  test('a later compaction carries the earlier count forward', async () => {
    const first = await compactWithSummary(input([...dropped, ...retained]), async () => 'prose '.repeat(100))
    const second = compact(input([...first.messages, { role: 'user', content: 'next' }]))
    expect(second.summary).toContain('3 image(s) omitted from compacted history; saved files: /tmp/a b/one.png')
  })

  test.each([
    ['ten long paths', 300],
    ['ten paths longer than the whole budget', 3000],
  ])('%s never displace the count or exceed the budgets', async (_name, length) => {
    const many = Array.from({ length: 10 }, (_, i): ChatMessage => {
      const content = `${'z'.repeat(900)}\nscreenshot saved to /tmp/${'d'.repeat(length)}/${i}.png`
      return { role: 'user', content, images: [shot] }
    })
    const count = '10 image(s) omitted from compacted history'
    let digest = ''
    const modelled = await compactWithSummary(input([...many, ...retained]), async (text) => {
      digest = text
      return 'y'.repeat(5000)
    })
    const fallback = compact(input([...many, ...retained]))

    expect(digest).toContain(count)
    expect(digest.length).toBeLessThanOrEqual(6000)
    for (const { summary } of [modelled, fallback]) {
      expect(summary).toContain(count)
      expect(summary.length).toBeLessThanOrEqual(2000)
    }
  })

  test('every image in a multi-image turn is counted, and empty arrays are not', () => {
    const turns: ChatMessage[] = [
      { role: 'user', content: 'three', images: [shot, pasted, shot] },
      { role: 'user', content: 'none', images: [] },
      { role: 'user', content: 'two', images: [pasted, pasted] },
    ]
    expect(compact(input([...turns, ...retained])).summary).toContain('5 image(s) omitted')
    expect(compact(input([turns[1]!, ...retained])).summary).not.toContain('omitted')
  })

  test('no notice when no images are dropped', () => {
    const result = compact(input([{ role: 'user', content: 'hello' }, ...retained]))
    expect(result.summary).not.toContain('omitted from compacted history')
  })
})
