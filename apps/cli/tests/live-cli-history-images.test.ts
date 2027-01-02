import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import type { RuntimeEvent, SessionRecord } from '@orchentra/cli-core'
import { hydrateSessionRecords } from '../src/live-cli-history'

const hash = (data: string): string => createHash('sha256').update(data).digest('hex')

describe('hydrateSessionRecords images', () => {
  test('a JSON round trip restores tool and user images exactly', () => {
    const shot = { mediaType: 'image/webp', data: Buffer.from('tool pixels').toString('base64') }
    const pasted = { mediaType: 'image/png', data: Buffer.from('user pixels').toString('base64') }
    const events: RuntimeEvent[] = [
      { kind: 'user_message', content: 'look', images: [pasted] } as RuntimeEvent,
      { kind: 'tool_use', call: { id: 'call-7', name: 'browser_screenshot', input: {} } },
      { kind: 'tool_result', result: { id: 'call-7', content: 'ok', isError: false, images: [shot] } },
    ]
    const meta = { id: 's', createdAt: '', cwd: '', model: 'm' }
    const records = JSON.parse(JSON.stringify(events.map((event) => ({ meta, event, at: '' })))) as SessionRecord[]

    const { messages } = hydrateSessionRecords(records, 'off')

    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool'])
    const [user, , tool] = messages
    expect(tool?.toolCallId).toBe('call-7')
    expect(tool?.images?.map((i) => [i.mediaType, hash(i.data)])).toEqual([[shot.mediaType, hash(shot.data)]])
    expect(user?.images?.map((i) => [i.mediaType, hash(i.data)])).toEqual([[pasted.mediaType, hash(pasted.data)]])
  })

  const one = { mediaType: 'image/png', data: 'b25l' }
  const two = { mediaType: 'image/gif', data: 'dHdv' }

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
    ['several images among junk', [one, null, two, { data: 'a' }], [one, two]],
  ])('corrupt JSONL with %s restores only valid images', (_name, images, expected) => {
    const meta = { id: 's', createdAt: '', cwd: '', model: 'm' }
    const restore = (events: unknown[]): ReturnType<typeof hydrateSessionRecords>['messages'] =>
      hydrateSessionRecords(events.map((event) => ({ meta, event, at: '' })) as SessionRecord[], 'off').messages
    const restored = [
      ...restore([
        { kind: 'user_message', content: 'u', images },
        { kind: 'tool_use', call: { id: 'c', name: 't', input: {} } },
        { kind: 'tool_result', result: { id: 'c', content: 't', isError: false, images } },
      ]).filter((m) => m.role !== 'assistant'),
      ...restore([
        {
          kind: 'compacted',
          summary: 's',
          droppedMessageCount: 1,
          tokensSaved: 1,
          retainedMessages: [{ role: 'user', content: 'u', images }],
        },
      ]),
    ]

    expect(restored).toHaveLength(3)
    for (const message of restored) {
      expect(message.images).toEqual(expected)
      expect('images' in message).toBe(expected !== undefined)
    }
  })
})
